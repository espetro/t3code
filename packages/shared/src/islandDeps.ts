// oxlint-disable effecttsgo/node-builtin-import -- Island provisioning copies package files before Effect services load.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const provisionIslandModuleInner = (name: string, seen: Set<string>): boolean => {
  if (seen.has(name)) return true;
  seen.add(name);
  const nodeModules = NodePath.resolve(import.meta.dirname, "..");
  const target = NodePath.join(nodeModules, name);
  const depsRoot = NodePath.join(NodePath.dirname(process.execPath), "island-deps");
  const packaged = NodePath.join(depsRoot, "modules", name);
  const legacy = NodePath.join(depsRoot, name);
  const source = NodeFS.existsSync(NodePath.join(packaged, "package.json")) ? packaged : legacy;
  if (!NodeFS.existsSync(NodePath.join(target, "package.json"))) {
    if (!NodeFS.existsSync(NodePath.join(source, "package.json"))) return false;
    NodeFS.rmSync(target, { recursive: true, force: true });
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    const temporary = `${target}.provision-${NodeCrypto.randomUUID()}`;
    NodeFS.rmSync(temporary, { recursive: true, force: true });
    NodeFS.cpSync(source, temporary, { recursive: true });
    try {
      NodeFS.renameSync(temporary, target);
    } catch (error) {
      NodeFS.rmSync(temporary, { recursive: true, force: true });
      if (!NodeFS.existsSync(NodePath.join(target, "package.json"))) throw error;
    }
  }
  try {
    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(target, "package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    for (const dependency of Object.keys({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
    })) {
      if (NodeFS.existsSync(NodePath.join(depsRoot, "modules", dependency, "package.json"))) {
        provisionIslandModuleInner(dependency, seen);
      }
    }
  } catch {}
  return true;
};

/** Copies a dependency shipped beside a scriptc binary into its island extraction. */
export const provisionIslandModule = (name: string): boolean =>
  provisionIslandModuleInner(name, new Set());
