// Bounded per-item command tails for subscribeCommandOutput.
const TAIL_CAP = 64 * 1024;

export interface CommandOutputFrame {
  readonly kind: "replace" | "append";
  readonly text: string;
  readonly truncated: boolean;
  readonly running: boolean;
}

interface CommandTail {
  text: string;
  truncated: boolean;
  running: boolean;
  readonly subscribers: Array<{ readonly send: (frame: CommandOutputFrame) => void }>;
}

const tails = new Map<string, CommandTail>();

const tailKey = (threadId: string, itemId: string): string => `${threadId}:${itemId}`;

export const replaceCommandOutput = (
  threadId: string,
  itemId: string,
  text: string,
  running: boolean,
) => {
  const key = tailKey(threadId, itemId);
  const truncated = text.length > TAIL_CAP;
  const clipped = truncated ? text.slice(-TAIL_CAP) : text;
  const existing = tails.get(key);
  const next: CommandTail = {
    text: clipped,
    truncated,
    running,
    subscribers: existing?.subscribers ?? [],
  };
  tails.set(key, next);
  const frame: CommandOutputFrame = { kind: "replace", text: clipped, truncated, running };
  for (const subscriber of next.subscribers) subscriber.send(frame);
};

export const appendCommandOutput = (
  threadId: string,
  itemId: string,
  chunk: string,
  running: boolean,
) => {
  const key = tailKey(threadId, itemId);
  const existing = tails.get(key);
  if (existing === undefined) {
    replaceCommandOutput(threadId, itemId, chunk, running);
    return;
  }
  let text = existing.text + chunk;
  let truncated = existing.truncated;
  if (text.length > TAIL_CAP) {
    text = text.slice(-TAIL_CAP);
    truncated = true;
  }
  existing.text = text;
  existing.truncated = truncated;
  existing.running = running;
  const frame: CommandOutputFrame = { kind: "append", text: chunk, truncated, running };
  for (const subscriber of existing.subscribers) subscriber.send(frame);
};

export const snapshotCommandOutput = (
  threadId: string,
  itemId: string,
): CommandOutputFrame | undefined => {
  const tail = tails.get(tailKey(threadId, itemId));
  if (tail === undefined) return undefined;
  return {
    kind: "replace",
    text: tail.text,
    truncated: tail.truncated,
    running: tail.running,
  };
};

export const subscribeCommandOutput = (
  threadId: string,
  itemId: string,
  send: (frame: CommandOutputFrame) => void,
): (() => void) => {
  const key = tailKey(threadId, itemId);
  const existing = tails.get(key);
  const subscriber = { send };
  if (existing === undefined) {
    tails.set(key, { text: "", truncated: false, running: true, subscribers: [subscriber] });
  } else {
    existing.subscribers.push(subscriber);
  }
  return () => {
    const current = tails.get(key);
    if (current === undefined) return;
    const index = current.subscribers.indexOf(subscriber);
    if (index >= 0) current.subscribers.splice(index, 1);
  };
};

export const clearCommandOutput = (threadId: string, itemId: string) => {
  tails.delete(tailKey(threadId, itemId));
};
