// oxlint-disable effecttsgo/node-builtin-import -- readdir with file types avoids an lstat per child
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

import { lowercasePlainWords, parseGlobQuery } from "./GlobQuery.ts";

import { type IgnoreFile, parseIgnoreFile } from "./IgnorePatterns.ts";

/**
 * Pure-TypeScript implementation of the fff FileFinder surface that
 * WorkspaceSearchIndex consumes. Exists so the server can index workspaces
 * without loading a native addon — which is what single-file executables and
 * ahead-of-time compiled builds require. No frecency database, no mmap cache,
 * no content index: those are unused or already compensated in this repo
 * (content search goes through git grep either way).
 *
 * Ordering is penalty-based through the repo's own scoreSubsequenceMatch, so
 * results rank consistently with the rest of the product's search UI rather
 * than with fff's internal scorer.
 */

interface FileEntry {
  readonly relativePath: string;
  readonly fileName: string;
  size: number;
  modified: number;
}

interface DirEntry {
  readonly relativePath: string;
  readonly dirName: string;
}

export interface ScanProgressShape {
  scannedFilesCount: number;
  isScanning: boolean;
  isWatcherReady: boolean;
  isWarmupComplete: boolean;
}

export interface WatchEventShape {
  path: string;
  kind: "created" | "modified" | "removed" | "rescan" | "renamed";
  from?: string;
}

type WatchBatchCallback = (events: Array<WatchEventShape>) => void;

type ResultOk<T> = { ok: true; value: T };
type ResultErr = { ok: false; error: string };
type ResultLike<T> = ResultOk<T> | ResultErr;

function okResult<T>(value: T): ResultOk<T> {
  return { ok: true, value };
}

function errResult(error: string): ResultErr {
  return { ok: false, error };
}

interface ParsedQuery {
  path: string;
  // The runtime shape is fff's Location; declared unknown because scriptc
  // cannot represent record unions.
  location?: unknown;
}

// "file.ts:42" and "file.ts:42:10" carry a location suffix the search itself
// must not treat as path characters.
function parseQuery(raw: string): ParsedQuery {
  const match = /^(.*?):(\d+)(?::(\d+))?$/.exec(raw);
  if (match && match[1] !== undefined && match[1].length > 0) {
    const line = parseInt(match[2]!, 10);
    if (match[3] !== undefined) {
      return {
        path: match[1],
        location: { type: "position", line, col: parseInt(match[3], 10) },
      };
    }
    return { path: match[1], location: { type: "line", line } };
  }
  return { path: raw };
}



// Mirror of t3's isGrepFilterWord: words that constrain which files a content
// search touches rather than what text it looks for.
const GREP_EXTENSION_WORD = /^\*\.[^*?[{]+$/;
const GREP_GLOB_CHARS = /[*?]|\{[^}]*,/;

function isGrepFilterWordLocal(word: string): boolean {
  if (word.startsWith("\\")) return false;
  if (word.startsWith("*")) return GREP_EXTENSION_WORD.test(word) || GREP_GLOB_CHARS.test(word);
  if (word.startsWith("!")) {
    const inner = word.slice(1);
    return isGrepFilterWordLocal(inner) || (Buffer.byteLength(inner) >= 3 && /[\p{L}\p{N}]/u.test(inner));
  }
  if (word.startsWith("/")) return /[^/]/.test(word);
  return word.endsWith("/") || word.startsWith("type:") || (GREP_GLOB_CHARS.test(word) && word.includes("/"));
}

interface IgnoreScope {
  readonly dirPrefix: string; // relative dir the ignore file sits in, "" for root, posix-style
  readonly ignore: IgnoreFile;
}

const SCAN_BATCH_MICROTASKS = 400;
const CONTENT_INDEX_MAX_BYTES = 512 * 1024;

const TEXT_EXTENSION = /\.(?:[cm]?[jt]sx?|json|md|txt|ya?ml|toml|xml|html?|css|s[cm]ss|less|svg|sh|bash|zsh|fish|py|rb|rs|go|java|kt|swift|c|h|cc|cpp|hpp|cs|php|lua|vim|sql|graphql|proto|env|ini|cfg|conf|gitignore|gitattributes|editorconfig|dockerfile|makefile|csv|tsv|log)$/i;

function looksLikeTextPath(relativePath: string): boolean {
  const name = relativePath.split("/").pop() ?? "";
  if (/^(dockerfile|makefile|license|readme|changelog)$/i.test(name)) return true;
  return TEXT_EXTENSION.test(name);
}

export class PureTsFileFinder {
  static create(options: {
    basePath: string;
    disableMmapCache?: boolean;
    disableContentIndexing?: boolean;
    aiMode?: boolean;
    disableWatch?: boolean;
  }): ResultLike<PureTsFileFinder> {
    try {
      const stat = NodeFS.statSync(options.basePath);
      if (!stat.isDirectory()) {
        return errResult(`basePath is not a directory: ${options.basePath}`);
      }
      return okResult(
        new PureTsFileFinder(
          options.basePath,
          options.disableWatch === true,
          options.disableContentIndexing !== true,
        ),
      );
    } catch (error) {
      return errResult(`FileFinder.create failed: ${String(error)}`);
    }
  }

  private readonly basePath: string;
  private readonly watchDisabled: boolean;
  private files: Array<FileEntry> = [];
  private dirs: Array<DirEntry> = [];
  private scannedCount = 0;
  private scanning = true;
  private watcherReady = false;
  private scanPromise: Promise<void>;
  private scanGeneration = 0;
  private destroyed = false;
  // Close-thunks rather than watcher objects: arrays of method-bearing
  // interface types do not lower in scriptc, plain function arrays do.
  private watchClosers: Array<() => void> = [];
  private subscribers = new Set<WatchBatchCallback>();
  private pendingEvents = new Map<string, WatchEventShape>();
  private flushScheduled = false;

  private readonly contentIndexing: boolean;
  private contents = new Map<string, string>();

  private constructor(basePath: string, watchDisabled: boolean, contentIndexing = true) {
    this.basePath = basePath;
    this.watchDisabled = watchDisabled;
    this.contentIndexing = contentIndexing;
    this.scanPromise = this.scan();
  }

  // ---------- scanning ----------

  private async scan(): Promise<void> {
    const generation = ++this.scanGeneration;
    this.scanning = true;
    this.watcherReady = false;
    const files: Array<FileEntry> = [];
    const dirs: Array<DirEntry> = [];
    let count = 0;

    interface Frame {
      absDir: string;
      relDir: string; // posix style, "" at root, no trailing slash
      scopes: ReadonlyArray<IgnoreScope>;
    }
    const stack: Array<Frame> = [{ absDir: this.basePath, relDir: "", scopes: [] }];
    let sinceYield = 0;

    while (stack.length > 0) {
      if (this.destroyed || generation !== this.scanGeneration) return;
      const frame = stack.pop()!;
      let dirents: Array<NodeFS.Dirent>;
      try {
        dirents = await NodeFSP.readdir(frame.absDir, { withFileTypes: true });
      } catch {
        continue; // unreadable directories are simply absent from the index
      }

      // A .gitignore here extends the scope chain for this directory downward.
      let scopes = frame.scopes;
      const gitignorePath = NodePath.join(frame.absDir, ".gitignore");
      try {
        const contents = await NodeFSP.readFile(gitignorePath, "utf8");
        scopes = [...scopes, { dirPrefix: frame.relDir, ignore: parseIgnoreFile(contents) }];
      } catch {
        // no gitignore here: chain unchanged
      }

      for (const dirent of dirents) {
        const name = dirent.name;
        const rel = frame.relDir === "" ? name : `${frame.relDir}/${name}`;
        const isDir = dirent.isDirectory();
        const isSymlink = dirent.isSymbolicLink();

        if (isDir && name === ".git") continue;
        if (this.isIgnored(scopes, rel, isDir)) continue;

        if (isDir) {
          dirs.push({ relativePath: `${rel}/`, dirName: `${name}/` });
          stack.push({ absDir: NodePath.join(frame.absDir, name), relDir: rel, scopes });
        } else if (dirent.isFile() || isSymlink) {
          // Symlinks are indexed by link name without following; fff treats
          // them as entries of their own kind and the consumer re-kinds them.
          files.push({ relativePath: rel, fileName: name, size: 0, modified: 0 });
        }
      }

      count += 1;
      sinceYield += 1;
      this.scannedCount = files.length;
      if (sinceYield >= SCAN_BATCH_MICROTASKS) {
        sinceYield = 0;
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    if (this.contentIndexing) {
      const contents = new Map<string, string>();
      for (const file of files) {
        if (this.destroyed || generation !== this.scanGeneration) return;
        if (!looksLikeTextPath(file.relativePath)) continue;
        try {
          const raw = await NodeFSP.readFile(NodePath.join(this.basePath, file.relativePath));
          if (raw.length > CONTENT_INDEX_MAX_BYTES) continue;
          if (raw.includes(0)) continue; // binary
          contents.set(file.relativePath, raw.toString("utf8"));
        } catch {
          // unreadable files simply have no searchable content
        }
      }
      this.contents = contents;
    }

    // Size/mtime fill-in is best-effort and lazily correct: the consumer
    // displays paths, not sizes, so stat failures leave zeroes.
    this.files = files;
    this.dirs = dirs;
    this.scannedCount = files.length;
    this.scanning = false;
    if (!this.watchDisabled) {
      this.startWatching();
    }
    this.watcherReady = true;
    void count;
  }

  private isIgnored(scopes: ReadonlyArray<IgnoreScope>, rel: string, isFolder: boolean): boolean {
    // The nearest .gitignore with an opinion wins, matching git's stacking.
    for (let index = scopes.length - 1; index >= 0; index -= 1) {
      const scope = scopes[index]!;
      if (scope.dirPrefix !== "" && !rel.startsWith(`${scope.dirPrefix}/`)) continue;
      const inner = scope.dirPrefix === "" ? rel : rel.slice(scope.dirPrefix.length + 1);
      const decision = scope.ignore.decide(inner, isFolder);
      if (decision === "ignored") return true;
      if (decision === "included") return false;
    }
    return false;
  }

  // ---------- watching ----------

  private startWatching(): void {
    if (this.destroyed) return;
    const watchDir = (absDir: string, relDir: string): void => {
      let watcher: ReturnType<typeof NodeFS.watch>;
      try {
        watcher = NodeFS.watch(absDir, (eventType, filename) => {
          if (!filename) return;
          const rel = relDir === "" ? filename : `${relDir}/${filename}`;
          const abs = NodePath.join(this.basePath, rel);
          if (eventType === "rename") {
            NodeFSP.stat(abs).then(
              (stat) => {
                this.noteEvent(rel, "created", abs);
                this.applyUpsert(rel, stat.isDirectory());
              },
              () => {
                this.noteEvent(rel, "removed", abs);
                this.applyRemove(rel);
              },
            );
          } else {
            this.noteEvent(rel, "modified", abs);
          }
        });
      } catch {
        return; // unwatcheable directory: events are best-effort
      }
      watcher.on("error", () => {});
      this.watchClosers.push(() => {
        watcher.close();
      });
    };

    // Watch every indexed directory; the walk already ran, so reuse its shape.
    watchDir(this.basePath, "");
    for (const dir of this.dirs) {
      const rel = dir.relativePath.replace(/\/$/, "");
      watchDir(NodePath.join(this.basePath, rel), rel);
    }
  }

  private noteEvent(rel: string, kind: WatchEventShape["kind"], abs: string): void {
    this.pendingEvents.set(rel, { path: abs, kind });
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setTimeout(() => {
      this.flushScheduled = false;
      if (this.pendingEvents.size === 0) return;
      const batch = Array.from(this.pendingEvents.values()).slice(0, 128);
      this.pendingEvents.clear();
      for (const subscriber of this.subscribers) {
        try {
          subscriber(batch);
        } catch {
          // a throwing subscriber must not break the others
        }
      }
    }, 50);
  }

  private applyUpsert(rel: string, isDirectory: boolean): void {
    if (isDirectory) {
      const key = `${rel}/`;
      if (!this.dirs.some((dir) => dir.relativePath === key)) {
        this.dirs.push({ relativePath: key, dirName: `${rel.split("/").pop()}/` });
      }
      return;
    }
    if (!this.files.some((file) => file.relativePath === rel)) {
      this.files.push({
        relativePath: rel,
        fileName: rel.split("/").pop() ?? rel,
        size: 0,
        modified: 0,
      });
    }
  }

  private applyRemove(rel: string): void {
    this.files = this.files.filter((file) => file.relativePath !== rel);
    const key = `${rel}/`;
    this.dirs = this.dirs.filter((dir) => dir.relativePath !== key && !dir.relativePath.startsWith(key));
    this.files = this.files.filter((file) => !file.relativePath.startsWith(`${key}`));
  }

  // ---------- public API ----------

  async waitForIndexReady(timeoutMs: number = 5000): Promise<ResultLike<boolean>> {
    const winner = await Promise.race([
      this.scanPromise.then(() => "done" as const),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), timeoutMs)),
    ]);
    // A scan that outlasts the wait is not an error: the caller proceeds with
    // whatever the index holds and the scan keeps filling it in.
    return okResult(winner === "done");
  }

  async getScanProgressAsync(): Promise<ResultLike<ScanProgressShape>> {
    return okResult({
      scannedFilesCount: this.scannedCount,
      isScanning: this.scanning,
      isWatcherReady: this.watcherReady,
      isWarmupComplete: !this.scanning,
    });
  }

  async scanFilesAsync(): Promise<ResultLike<void>> {
    await this.scan();
    return okResult(undefined);
  }

  async watchAsync(callback: WatchBatchCallback): Promise<ResultLike<() => void>> {
    this.subscribers.add(callback);
    return okResult(() => {
      this.subscribers.delete(callback);
    });
  }


  // ---------- content search ----------

  async grepAsync(
    rawQuery: string,
    options?: {
      maxFileSize?: number;
      maxMatchesPerFile?: number;
      smartCase?: boolean;
      cursor?: { readonly _offset: number } | null;
      mode?: "plain" | "regex" | "fuzzy" | "multi";
      timeBudgetMs?: number;
      pageSize?: number;
    },
  ): Promise<ResultLike<{
    items: Array<{
      relativePath: string;
      fileName: string;
      gitStatus: string;
      size: number;
      modified: number;
      isBinary: boolean;
      totalFrecencyScore: number;
      accessFrecencyScore: number;
      modificationFrecencyScore: number;
      lineNumber: number;
      col: number;
      byteOffset: number;
      lineContent: string;
      matchRanges: Array<[number, number]>;
    }>;
    totalMatched: number;
    totalFilesSearched: number;
    totalFiles: number;
    filteredFileCount: number;
    nextCursor: { readonly _offset: number } | null;
    regexFallbackError?: string;
  }>> {
    try {
      await this.scanPromise;
      const mode = options?.mode ?? "plain";
      const smartCase = options?.smartCase ?? true;
      const maxMatchesPerFile = options?.maxMatchesPerFile ?? 200;
      const pageSize = options?.pageSize ?? 100;
      const startOffset = options?.cursor?._offset ?? 0;

      // The query language splits into filter words (which files) and the
      // content needle (what text). The needle is everything that is not a
      // filter word, re-joined — usually a single word.
      const rawWords = rawQuery.split(/\s+/);
      const filterParts: Array<string> = [];
      const needleParts: Array<string> = [];
      for (const raw of rawWords) {
        if (raw === "") continue;
        if (isGrepFilterWordLocal(raw)) filterParts.push(raw);
        else needleParts.push(raw);
      }
      let needle = needleParts.join(" ");
      // t3 embeds `(?i)` or the \x00{0}(?i) sentinel inline to force
      // case-insensitive regex behavior; strip the sentinel form here.
      let forceInsensitive = false;
      const sentinel = "\\x00{0}(?i)";
      if (needle.includes(sentinel)) {
        forceInsensitive = true;
        needle = needle.replace(sentinel, "");
      } else if (needle.startsWith("(?i)")) {
        forceInsensitive = true;
        needle = needle.slice(4);
      }

      if (needle === "") {
        return okResult({
          items: [],
          totalMatched: 0,
          totalFilesSearched: 0,
          totalFiles: this.files.length,
          filteredFileCount: 0,
          nextCursor: null,
        });
      }

      let regex: RegExp | undefined;
      let regexFallbackError: string | undefined;
      if (mode === "regex") {
        const insensitive = forceInsensitive || (smartCase && needle === needle.toLowerCase());
        try {
          regex = new RegExp(needle, insensitive ? "giu" : "gu");
        } catch (error) {
          regexFallbackError = error instanceof Error ? error.message : String(error);
        }
      }
      const literalNeedle = regexFallbackError !== undefined || mode !== "regex" ? needle : undefined;
      const literalInsensitive =
        forceInsensitive || (smartCase && needle === needle.toLowerCase());

      // Candidate files: content-indexed, filter-word constrained. Filter
      // words evaluate through the same parseGlobQuery as name search.
      const filterQuery = filterParts.join(" ");
      const filterMatches = filterQuery.trim() === ""
        ? () => true
        : parseGlobQuery(lowercasePlainWords(filterQuery)).matches;
      const candidates: Array<FileEntry> = [];
      for (const file of this.files) {
        if (!this.contents.has(file.relativePath)) continue;
        if (filterMatches(file.relativePath)) candidates.push(file);
      }

      const items: Array<{
        relativePath: string;
        fileName: string;
        gitStatus: string;
        size: number;
        modified: number;
        isBinary: boolean;
        totalFrecencyScore: number;
        accessFrecencyScore: number;
        modificationFrecencyScore: number;
        lineNumber: number;
        col: number;
        byteOffset: number;
        lineContent: string;
        matchRanges: Array<[number, number]>;
      }> = [];
      let filesSearched = 0;
      let nextOffset: number | null = null;

      for (let index = startOffset; index < candidates.length; index += 1) {
        if (items.length >= pageSize) {
          nextOffset = index;
          break;
        }
        const file = candidates[index]!;
        filesSearched += 1;
        const content = this.contents.get(file.relativePath)!;
        const lines = content.split("\n");
        let matchesInFile = 0;
        let byteOffset = 0;
        for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
          if (matchesInFile >= maxMatchesPerFile) break;
          if (items.length >= pageSize) break;
          const line = lines[lineIndex]!;
          const ranges: Array<[number, number]> = [];
          if (regex !== undefined) {
            regex.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = regex.exec(line)) !== null) {
              ranges.push([match.index, match.index + match[0].length]);
              if (match[0] === "") regex.lastIndex = regex.lastIndex + 1;
            }
          } else if (literalNeedle !== undefined) {
            const haystack = literalInsensitive ? line.toLowerCase() : line;
            const needleProbe = literalInsensitive ? literalNeedle.toLowerCase() : literalNeedle;
            let from = 0;
            while (true) {
              const at = haystack.indexOf(needleProbe, from);
              if (at === -1) break;
              ranges.push([at, at + needleProbe.length]);
              from = at + Math.max(1, needleProbe.length);
            }
          }
          if (ranges.length > 0) {
            matchesInFile += 1;
            items.push({
              relativePath: file.relativePath,
              fileName: file.fileName,
              gitStatus: "clean",
              size: file.size,
              modified: file.modified,
              isBinary: false,
              totalFrecencyScore: 0,
              accessFrecencyScore: 0,
              modificationFrecencyScore: 0,
              lineNumber: lineIndex + 1,
              col: ranges[0]![0] + 1,
              byteOffset: byteOffset + ranges[0]![0],
              lineContent: line,
              matchRanges: ranges,
            });
          }
          byteOffset += line.length + 1;
        }
      }

      return okResult({
        items,
        totalMatched: items.length,
        totalFilesSearched: filesSearched,
        totalFiles: this.files.length,
        filteredFileCount: candidates.length,
        nextCursor: nextOffset === null ? null : { _offset: nextOffset } as never,
        ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
      });
    } catch (error) {
      return errResult(`grepAsync failed: ${String(error)}`);
    }
  }

  destroy(): void {
    this.destroyed = true;
    for (const close of this.watchClosers) {
      try {
        close();
      } catch {
        // already closed
      }
    }
    this.watchClosers = [];
    this.subscribers.clear();
  }

  // ---------- searching ----------

  // Matching delegates to the shared implementation of fff's query language:
  // extension words, crossing-wildcard globs, exclusion and folder words are
  // exactly what WorkspaceSearchIndex applies to symlinks, so index results
  // and symlink results cannot disagree.
  private rankFile(file: FileEntry, query: string): number | null {
    const normalized = lowercasePlainWords(query);
    const { fuzzy, matches } = parseGlobQuery(normalized);
    if (!matches(file.relativePath)) return null;
    const needle = fuzzy.toLowerCase();
    if (needle.trim() === "") return 0;
    const penalty = scoreSubsequenceMatch(file.relativePath.toLowerCase(), needle);
    if (penalty === null) return null;
    const namePenalty = scoreSubsequenceMatch(file.fileName.toLowerCase(), needle, {
      ignorePosition: true,
    });
    const bonus = namePenalty !== null && file.relativePath.length > file.fileName.length ? 50 : 0;
    return penalty - bonus;
  }

  private pageFiles(ranked: Array<{ penalty: number; value: FileEntry }>, pageIndex: number, pageSize: number) {
    ranked.sort((a, b) =>
      a.penalty - b.penalty || a.value.relativePath.length - b.value.relativePath.length);
    const start = pageIndex * pageSize;
    return ranked.slice(start, start + pageSize).map((entry) => entry.value);
  }

  private pageDirs(ranked: Array<{ penalty: number; value: DirEntry }>, pageIndex: number, pageSize: number) {
    ranked.sort((a, b) =>
      a.penalty - b.penalty || a.value.relativePath.length - b.value.relativePath.length);
    const start = pageIndex * pageSize;
    return ranked.slice(start, start + pageSize).map((entry) => entry.value);
  }

  async fileSearchAsync(
    rawQuery: string,
    options?: { pageIndex?: number; pageSize?: number; currentFile?: string },
  ): Promise<ResultLike<{
    items: Array<{
      relativePath: string;
      fileName: string;
      size: number;
      modified: number;
      accessFrecencyScore: number;
      modificationFrecencyScore: number;
      totalFrecencyScore: number;
      gitStatus: string;
    }>;
    scores: Array<never>;
    totalMatched: number;
    totalFiles: number;
    // scriptc cannot represent record unions, so the declared type widens;
    // the runtime shape is fff's Location exactly.
    location?: unknown;
  }>> {
    try {
      await this.scanPromise;
      const { path: queryText, location } = parseQuery(rawQuery);
      const query = queryText;
      const pageIndex = options?.pageIndex ?? 0;
      const pageSize = options?.pageSize ?? 100;

      const ranked: Array<{ penalty: number; value: FileEntry }> = [];
      for (const file of this.files) {
        const penalty = query.trim() === "" ? 0 : this.rankFile(file, query);
        if (penalty !== null) ranked.push({ penalty, value: file });
      }
      const totalMatched = ranked.length;
      const items = this.pageFiles(ranked, pageIndex, pageSize).map((file) => ({
        relativePath: file.relativePath,
        fileName: file.fileName,
        size: file.size,
        modified: file.modified,
        accessFrecencyScore: 0,
        modificationFrecencyScore: 0,
        totalFrecencyScore: 0,
        gitStatus: "clean",
      }));
      // Conditional spreads make a literal union-shaped, which scriptc cannot
      // represent in the Result union; the key is always present instead.
      const out: {
        items: typeof items;
        scores: Array<never>;
        totalMatched: number;
        totalFiles: number;
        location: unknown;
      } = { items, scores: [], totalMatched, totalFiles: this.files.length, location: null };
      if (location !== undefined) out.location = location;
      return okResult(out);
    } catch (error) {
      return errResult(`fileSearchAsync failed: ${String(error)}`);
    }
  }

  async directorySearchAsync(
    rawQuery: string,
    options?: { pageIndex?: number; pageSize?: number },
  ): Promise<ResultLike<{
    items: Array<{ relativePath: string; dirName: string; maxAccessFrecency: number }>;
    scores: Array<never>;
    totalMatched: number;
    totalDirs: number;
  }>> {
    try {
      await this.scanPromise;
      const { path: queryText } = parseQuery(rawQuery);
      const query = queryText.toLowerCase();
      const pageIndex = options?.pageIndex ?? 0;
      const pageSize = options?.pageSize ?? 100;

      const ranked: Array<{ penalty: number; value: DirEntry }> = [];
      for (const dir of this.dirs) {
        const penalty = query === "" ? 0 : scoreSubsequenceMatch(dir.relativePath.toLowerCase(), query);
        if (penalty !== null) ranked.push({ penalty, value: dir });
      }
      // The root directory always participates in empty queries, mirroring
      // the consumer's expectation that one entry has relativePath length 0.
      if (query === "") {
        ranked.unshift({ penalty: -1, value: { relativePath: "", dirName: "" } });
      }
      const totalMatched = query === "" ? ranked.length : ranked.length;
      const items = this.pageDirs(ranked, pageIndex, pageSize).map((dir) => ({
        relativePath: dir.relativePath,
        dirName: dir.dirName,
        maxAccessFrecency: 0,
      }));
      return okResult({ items, scores: [], totalMatched, totalDirs: this.dirs.length });
    } catch (error) {
      return errResult(`directorySearchAsync failed: ${String(error)}`);
    }
  }

  async mixedSearchAsync(
    rawQuery: string,
    options?: { pageIndex?: number; pageSize?: number },
  ): Promise<ResultLike<{
    items: Array<
      | { type: "file"; item: FileEntry & { accessFrecencyScore: number; modificationFrecencyScore: number; totalFrecencyScore: number; gitStatus: string } }
      | { type: "directory"; item: { relativePath: string; dirName: string; maxAccessFrecency: number } }
    >;
    scores: Array<never>;
    totalMatched: number;
    totalFiles: number;
    totalDirs: number;
    location?: unknown;
  }>> {
    try {
      await this.scanPromise;
      const { path: queryText, location } = parseQuery(rawQuery);
      const query = queryText;
      const pageIndex = options?.pageIndex ?? 0;
      const pageSize = options?.pageSize ?? 100;

      const ranked: Array<{ penalty: number; kind: "file" | "directory"; file?: FileEntry; dir?: DirEntry }> = [];
      for (const file of this.files) {
        const penalty = query.trim() === "" ? 0 : this.rankFile(file, query);
        if (penalty !== null) ranked.push({ penalty, kind: "file", file });
      }
      for (const dir of this.dirs) {
        const penalty = query === "" ? 1 : scoreSubsequenceMatch(dir.relativePath.toLowerCase(), query);
        if (penalty !== null) ranked.push({ penalty, kind: "directory", dir });
      }
      ranked.sort((a, b) => a.penalty - b.penalty);
      const start = pageIndex * pageSize;
      const items = ranked.slice(start, start + pageSize).map((entry) => {
        if (entry.kind === "file") {
          const file = entry.file!;
          return {
            type: "file" as const,
            item: {
              ...file,
              accessFrecencyScore: 0,
              modificationFrecencyScore: 0,
              totalFrecencyScore: 0,
              gitStatus: "clean",
            },
          };
        }
        const dir = entry.dir!;
        return {
          type: "directory" as const,
          item: { relativePath: dir.relativePath, dirName: dir.dirName, maxAccessFrecency: 0 },
        };
      });
      const out: {
        items: typeof items;
        scores: Array<never>;
        totalMatched: number;
        totalFiles: number;
        totalDirs: number;
        location: unknown;
      } = {
        items,
        scores: [],
        totalMatched: ranked.length,
        totalFiles: this.files.length,
        totalDirs: this.dirs.length,
        location: null,
      };
      if (location !== undefined) out.location = location;
      return okResult(out);
    } catch (error) {
      return errResult(`mixedSearchAsync failed: ${String(error)}`);
    }
  }
}
