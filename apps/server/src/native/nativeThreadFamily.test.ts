import { expect, it } from "vite-plus/test";

import { nativeFamilyThreads, nativeForkedThread, nativeRootThreadId } from "./nativeThreadFamily.ts";

it("forks a thread with lineage and copies messages up to the source run", () => {
  const source = {
    thread: {
      id: "root",
      title: "Root",
      projectId: "p1",
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "root" },
    },
    runs: [
      { id: "r1", threadId: "root", status: "completed" },
      { id: "r2", threadId: "root", status: "completed" },
    ],
    messages: [
      { id: "m1", threadId: "root", runId: "r1", text: "one" },
      { id: "m2", threadId: "root", runId: "r2", text: "two" },
    ],
    turnItems: [
      { id: "i1", threadId: "root", runId: "r1" },
      { id: "i2", threadId: "root", runId: "r2" },
    ],
    plans: [],
  };
  const forked = nativeForkedThread({
    source,
    targetThreadId: "child",
    title: "Fork",
    sourcePoint: { type: "run", runId: "r1" },
    now: "2026-01-01T00:00:00.000Z",
  });
  expect(nativeRootThreadId(forked.thread)).toBe("root");
  expect(forked.thread.lineage).toEqual({
    parentThreadId: "root",
    relationshipToParent: "fork",
    rootThreadId: "root",
    sideChat: false,
  });
  expect(forked.messages.map((message) => Reflect.get(message, "id"))).toEqual(["m1"]);
  expect(forked.runs.map((run) => Reflect.get(run, "id"))).toEqual(["r1"]);
  const family = nativeFamilyThreads(
    [{ thread: source.thread }, { thread: forked.thread }],
    "child",
  );
  expect(family.map((record) => Reflect.get(record.thread, "id"))).toEqual(["root", "child"]);
});
