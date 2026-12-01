export interface NativeFamilyThread {
  readonly thread: Record<string, unknown>;
}

const lineageRecord = (thread: Record<string, unknown>): Record<string, unknown> | undefined => {
  const lineage = Reflect.get(thread, "lineage");
  return typeof lineage === "object" && lineage !== null
    ? (lineage as Record<string, unknown>)
    : undefined;
};

export const nativeRootThreadId = (thread: Record<string, unknown>): string => {
  const lineage = lineageRecord(thread);
  const root = lineage === undefined ? undefined : Reflect.get(lineage, "rootThreadId");
  if (typeof root === "string" && root.length > 0) return root;
  return String(Reflect.get(thread, "id") ?? "");
};

export const nativeFamilyThreads = <T extends NativeFamilyThread>(
  threads: ReadonlyArray<T>,
  threadId: string,
): Array<T> => {
  const seed = threads.find((record) => Reflect.get(record.thread, "id") === threadId);
  if (seed === undefined) return [];
  const rootId = nativeRootThreadId(seed.thread);
  return threads.filter((record) => {
    if (Reflect.get(record.thread, "deletedAt") != null) return false;
    const id = String(Reflect.get(record.thread, "id") ?? "");
    return id === rootId || nativeRootThreadId(record.thread) === rootId;
  });
};

const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const runIdOf = (value: Record<string, unknown>): string | undefined => {
  const runId = Reflect.get(value, "runId") ?? Reflect.get(value, "id");
  return typeof runId === "string" ? runId : undefined;
};

const sliceUntilRun = <T extends Record<string, unknown>>(
  items: ReadonlyArray<T>,
  runId: string,
  idField: "runId" | "id",
): Array<T> => {
  const index = items.findIndex((item) => Reflect.get(item, idField) === runId);
  if (index < 0) return items.map((item) => cloneJson(item));
  return items.slice(0, index + 1).map((item) => cloneJson(item));
};

export const nativeForkedThread = (input: {
  readonly source: {
    readonly thread: Record<string, unknown>;
    readonly runs: Array<Record<string, unknown>>;
    readonly messages: Array<Record<string, unknown>>;
    readonly turnItems: Array<Record<string, unknown>>;
    readonly plans: Array<Record<string, unknown>>;
  };
  readonly targetThreadId: string;
  readonly title?: string;
  readonly sideChat?: boolean;
  readonly sourcePoint?: Record<string, unknown>;
  readonly now: string;
  readonly createdBy?: unknown;
  readonly creationSource?: unknown;
}): {
  readonly thread: Record<string, unknown>;
  readonly runs: Array<Record<string, unknown>>;
  readonly messages: Array<Record<string, unknown>>;
  readonly turnItems: Array<Record<string, unknown>>;
  readonly plans: Array<Record<string, unknown>>;
} => {
  const sourceId = String(Reflect.get(input.source.thread, "id") ?? "");
  const rootId = nativeRootThreadId(input.source.thread);
  const point = input.sourcePoint ?? { type: "latest_stable" };
  const pointType = Reflect.get(point, "type");
  const pointRunId = Reflect.get(point, "runId");
  const untilRun = pointType === "run" && typeof pointRunId === "string" ? pointRunId : undefined;
  const runs =
    untilRun === undefined
      ? input.source.runs.map((run) => cloneJson(run))
      : sliceUntilRun(input.source.runs, untilRun, "id");
  const allowedRuns = new Set(runs.map((run) => String(Reflect.get(run, "id") ?? "")));
  const messages = input.source.messages
    .filter((message) => {
      const runId = runIdOf(message);
      return runId === undefined || allowedRuns.has(runId);
    })
    .map((message) => cloneJson(message));
  const turnItems = input.source.turnItems
    .filter((item) => {
      const runId = runIdOf(item);
      return runId === undefined || allowedRuns.has(runId);
    })
    .map((item) => cloneJson(item));
  const thread = {
    ...cloneJson(input.source.thread),
    createdBy: input.createdBy ?? "user",
    creationSource: input.creationSource ?? "web",
    id: input.targetThreadId,
    title: input.title ?? `${String(Reflect.get(input.source.thread, "title") ?? "Thread")} (fork)`,
    lineage: {
      parentThreadId: sourceId,
      relationshipToParent: input.sideChat === true ? "side_chat" : "fork",
      rootThreadId: rootId.length > 0 ? rootId : sourceId,
      sideChat: input.sideChat === true,
    },
    forkedFrom:
      untilRun === undefined
        ? { type: "latest_stable", threadId: sourceId }
        : { type: "run", threadId: sourceId, runId: untilRun },
    latestRunId: runs[runs.length - 1] === undefined ? null : Reflect.get(runs[runs.length - 1] ?? {}, "id"),
    activeRunId: null,
    status: "idle",
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    pinnedAt: null,
    snoozedUntil: null,
  };
  for (const message of messages) Reflect.set(message, "threadId", input.targetThreadId);
  for (const item of turnItems) Reflect.set(item, "threadId", input.targetThreadId);
  for (const run of runs) Reflect.set(run, "threadId", input.targetThreadId);
  return {
    thread,
    runs,
    messages,
    turnItems,
    plans: input.source.plans.map((plan) => cloneJson(plan)),
  };
};
