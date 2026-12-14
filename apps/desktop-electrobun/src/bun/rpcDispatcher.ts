// Bun-side end of the desktopBridge surface. Services register method
// implementations here; the preload's generic forwarding means a method
// exists for the renderer as soon as its handler is registered — everything
// else rejects with an explicit not-ported error so parity gaps are loud in
// development instead of silently undefined.
//
// Event streams mirror Electron's main→renderer pushes: services call
// emitEvent, which the dispatcher forwards to webviews that subscribed.

type Handler = (params: unknown) => unknown | Promise<unknown>;

const handlers = new Map<string, Handler>();
const eventSubscribers = new Set<string>();
let emit: ((event: string, payload: unknown) => void) | null = null;

export const registerBridgeEmitter = (emitter: (event: string, payload: unknown) => void) => {
  emit = emitter;
};

export const emitBridgeEvent = (event: string, payload: unknown) => {
  if (eventSubscribers.has(event)) emit?.(event, payload);
};

export const registerBridgeMethod = (name: string, handler: Handler) => {
  handlers.set(name, handler);
};

export const registerBridgeMethods = (methods: Record<string, Handler>) => {
  for (const [name, handler] of Object.entries(methods)) {
    handlers.set(name, handler);
  }
};

export const dispatchBridgeRequest = async (
  method: string,
  params: unknown,
): Promise<unknown> => {
  if (method === "subscribe") {
    const event = (params as { event?: unknown })?.event;
    if (typeof event === "string") eventSubscribers.add(event);
    return null;
  }
  const handler = handlers.get(method);
  if (handler === undefined) {
    throw new Error(`desktopBridge method not yet ported: ${method}`);
  }
  return handler(params);
};
