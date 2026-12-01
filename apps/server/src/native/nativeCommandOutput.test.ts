import { expect, it } from "vite-plus/test";

import {
  appendCommandOutput,
  replaceCommandOutput,
  snapshotCommandOutput,
  subscribeCommandOutput,
} from "./nativeCommandOutput.ts";

it("replaces then appends frames to subscribers", () => {
  const frames: Array<{ kind: string; text: string; running: boolean }> = [];
  const unsubscribe = subscribeCommandOutput("thread-1", "item-1", (frame) => {
    frames.push({ kind: frame.kind, text: frame.text, running: frame.running });
  });
  replaceCommandOutput("thread-1", "item-1", "hello", true);
  appendCommandOutput("thread-1", "item-1", " world", true);
  appendCommandOutput("thread-1", "item-1", "!", false);
  unsubscribe();
  const snapshot = snapshotCommandOutput("thread-1", "item-1");
  expect(snapshot?.kind).toBe("replace");
  expect(snapshot?.text).toBe("hello world!");
  expect(snapshot?.running).toBe(false);
  expect(frames.map((frame) => frame.kind)).toEqual(["replace", "append", "append"]);
});
