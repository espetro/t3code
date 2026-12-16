// Renderer-ready queue for links arriving from the OS or a second launch.
// Semantics mirror DesktopWebLinks: hold every link until the web app says its
// listener is up, then deliver in order and reveal the window.
import { emitBridgeEvent, registerBridgeMethods } from "./rpcDispatcher.ts";
import { revealMainWindow } from "./windowServices.ts";

let rendererReady = false;
const pending: string[] = [];

const flush = () => {
  if (!rendererReady) return;
  const delivering = pending.splice(0);
  for (const url of delivering) emitBridgeEvent("web-link-open", url);
  if (delivering.length > 0) revealMainWindow();
};

export const receiveWebLink = (url: string) => {
  pending.push(url);
  flush();
};

registerBridgeMethods({
  "webLinks.setReady": (params) => {
    rendererReady = params === true;
    flush();
  },
});
