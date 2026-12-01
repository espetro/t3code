export interface NativeSearchHit {
  readonly threadId: string;
  readonly projectId: string;
  readonly source: string;
  readonly snippet: string;
  readonly messageCreatedAt: string | null;
  readonly hits: number;
  readonly messageId?: string;
}

export const scanNativeMessages = (
  threads: ReadonlyArray<{
    readonly thread: Record<string, unknown>;
    readonly messages: ReadonlyArray<Record<string, unknown>>;
  }>,
  query: string,
  limit: number,
): Array<NativeSearchHit> => {
  const needle = query.toLowerCase();
  const matches: Array<NativeSearchHit> = [];
  if (needle.length < 2) return matches;
  for (const record of threads) {
    if (matches.length >= limit) break;
    const threadMessages = record.messages;
    for (let index = threadMessages.length - 1; index >= 0; index -= 1) {
      if (matches.length >= limit) break;
      const message = threadMessages[index];
      if (message === undefined) continue;
      const text = String(Reflect.get(message, "text") ?? "");
      const at = text.toLowerCase().indexOf(needle);
      if (at < 0) continue;
      const start = Math.max(0, at - 60);
      const snippet = text.slice(start, Math.min(text.length, at + needle.length + 120));
      const messageId = Reflect.get(message, "id");
      matches.push({
        threadId: String(Reflect.get(record.thread, "id") ?? ""),
        projectId: String(Reflect.get(record.thread, "projectId") ?? ""),
        source: Reflect.get(message, "role") === "assistant" ? "assistant" : "user",
        snippet: snippet.slice(0, 240),
        messageCreatedAt:
          typeof Reflect.get(message, "createdAt") === "string"
            ? String(Reflect.get(message, "createdAt"))
            : null,
        hits: 1,
        ...(typeof messageId === "string" ? { messageId } : {}),
      });
    }
  }
  return matches;
};
