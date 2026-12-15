(() => {
  // .hutch/devkit/api/shared/rpc.ts
  var MAX_ID = 10000000000;
  var DEFAULT_MAX_REQUEST_TIME = 1000;
  function missingTransportMethodError(methods, action) {
    const methodsString = methods.map((m) => `"${m}"`).join(", ");
    return new Error(`This RPC instance cannot ${action} because the transport did not provide one or more of these methods: ${methodsString}`);
  }
  function createRPC(options = {}) {
    let debugHooks = {};
    let transport = {};
    let requestHandler = undefined;
    function setTransport(newTransport) {
      if (transport.unregisterHandler)
        transport.unregisterHandler();
      transport = newTransport;
      transport.registerHandler?.(handler);
    }
    function setRequestHandler(h) {
      if (typeof h === "function") {
        requestHandler = h;
        return;
      }
      requestHandler = (method, params) => {
        const handlerFn = h[method];
        if (handlerFn)
          return handlerFn(params);
        const fallbackHandler = h._;
        if (!fallbackHandler)
          throw new Error(`The requested method has no handler: ${String(method)}`);
        return fallbackHandler(method, params);
      };
    }
    const { maxRequestTime = DEFAULT_MAX_REQUEST_TIME } = options;
    if (options.transport)
      setTransport(options.transport);
    if (options.requestHandler)
      setRequestHandler(options.requestHandler);
    if (options._debugHooks)
      debugHooks = options._debugHooks;
    let lastRequestId = 0;
    function getRequestId() {
      if (lastRequestId <= MAX_ID)
        return ++lastRequestId;
      return lastRequestId = 0;
    }
    const requestListeners = new Map;
    const requestTimeouts = new Map;
    const requestDeadlines = new Map;
    function startRequestTimeout(requestId, requestOptions) {
      const requestMaxRequestTime = requestOptions?.maxRequestTime ?? maxRequestTime;
      if (requestMaxRequestTime === Infinity || !requestListeners.has(requestId))
        return;
      requestDeadlines.set(requestId, performance.now() + requestMaxRequestTime);
      requestTimeouts.set(requestId, setTimeout(() => {
        requestTimeouts.delete(requestId);
        requestDeadlines.delete(requestId);
        const listener = requestListeners.get(requestId);
        requestListeners.delete(requestId);
        listener?.reject(new Error("RPC request timed out."));
      }, requestMaxRequestTime));
    }
    function rejectRequestSend(requestId, error) {
      const listener = requestListeners.get(requestId);
      if (!listener)
        return;
      requestListeners.delete(requestId);
      listener.reject(error instanceof Error ? error : new Error(String(error)));
    }
    function requestFn(method, ...args) {
      const params = args[0];
      const requestOptions = args[1];
      return new Promise((resolve, reject) => {
        if (!transport.send)
          throw missingTransportMethodError(["send"], "make requests");
        const requestId = getRequestId();
        const request = {
          type: "request",
          id: requestId,
          method,
          params
        };
        requestListeners.set(requestId, { resolve, reject });
        try {
          debugHooks.onSend?.(request);
          const sendResult = transport.send(request);
          if (sendResult && typeof sendResult.then === "function") {
            Promise.resolve(sendResult).then(() => startRequestTimeout(requestId, requestOptions), (error) => rejectRequestSend(requestId, error));
          } else {
            startRequestTimeout(requestId, requestOptions);
          }
        } catch (error) {
          rejectRequestSend(requestId, error);
        }
      });
    }
    const request = new Proxy(requestFn, {
      get: (target, prop, receiver) => {
        if (prop in target)
          return Reflect.get(target, prop, receiver);
        return (params, requestOptions) => requestFn(prop, params, requestOptions);
      }
    });
    const requestProxy = request;
    function sendFn(message, ...args) {
      const payload = args[0];
      if (!transport.send)
        throw missingTransportMethodError(["send"], "send messages");
      const rpcMessage = {
        type: "message",
        id: message,
        payload
      };
      debugHooks.onSend?.(rpcMessage);
      return transport.send(rpcMessage);
    }
    const send = new Proxy(sendFn, {
      get: (target, prop, receiver) => {
        if (prop in target)
          return Reflect.get(target, prop, receiver);
        return (payload) => sendFn(prop, payload);
      }
    });
    const sendProxy = send;
    const messageListeners = new Map;
    const wildcardMessageListeners = new Set;
    function addMessageListener(message, listener) {
      if (!transport.registerHandler)
        throw missingTransportMethodError(["registerHandler"], "register message listeners");
      if (message === "*") {
        wildcardMessageListeners.add(listener);
        return;
      }
      if (!messageListeners.has(message))
        messageListeners.set(message, new Set);
      messageListeners.get(message).add(listener);
    }
    function removeMessageListener(message, listener) {
      if (message === "*") {
        wildcardMessageListeners.delete(listener);
        return;
      }
      messageListeners.get(message)?.delete(listener);
      if (messageListeners.get(message)?.size === 0)
        messageListeners.delete(message);
    }
    async function handler(message) {
      debugHooks.onReceive?.(message);
      if (!("type" in message))
        throw new Error("Message does not contain a type.");
      if (message.type === "request") {
        if (!transport.send || !requestHandler)
          throw missingTransportMethodError(["send", "requestHandler"], "handle requests");
        const { id, method, params } = message;
        let response;
        try {
          response = {
            type: "response",
            id,
            success: true,
            payload: await requestHandler(method, params)
          };
        } catch (error) {
          if (!(error instanceof Error))
            throw error;
          response = {
            type: "response",
            id,
            success: false,
            error: error.message
          };
        }
        debugHooks.onSend?.(response);
        transport.send(response);
        return;
      }
      if (message.type === "response") {
        const timeout = requestTimeouts.get(message.id);
        if (timeout != null)
          clearTimeout(timeout);
        requestTimeouts.delete(message.id);
        const deadline = requestDeadlines.get(message.id);
        requestDeadlines.delete(message.id);
        const { resolve, reject } = requestListeners.get(message.id) ?? {};
        requestListeners.delete(message.id);
        if (deadline !== undefined && performance.now() >= deadline)
          reject?.(new Error("RPC request timed out."));
        else if (!message.success)
          reject?.(new Error(message.error));
        else
          resolve?.(message.payload);
        return;
      }
      if (message.type === "message") {
        for (const listener of wildcardMessageListeners)
          listener(message.id, message.payload);
        const listeners = messageListeners.get(message.id);
        if (!listeners)
          return;
        for (const listener of listeners)
          listener(message.payload);
        return;
      }
      throw new Error(`Unexpected RPC message type: ${message.type}`);
    }
    const proxy = { send: sendProxy, request: requestProxy };
    return {
      setTransport,
      setRequestHandler,
      request,
      requestProxy,
      send,
      sendProxy,
      addMessageListener,
      removeMessageListener,
      proxy
    };
  }
  function defineElectrobunRPC(_side, config) {
    const rpcOptions = {
      maxRequestTime: config.maxRequestTime,
      requestHandler: {
        ...config.handlers.requests,
        ...config.extraRequestHandlers
      },
      transport: {
        registerHandler: () => {}
      }
    };
    const rpc = createRPC(rpcOptions);
    const messageHandlers = config.handlers.messages;
    if (messageHandlers) {
      rpc.addMessageListener("*", (messageName, payload) => {
        const globalHandler = messageHandlers["*"];
        if (globalHandler) {
          globalHandler(messageName, payload);
        }
        const messageHandler = messageHandlers[messageName];
        if (messageHandler) {
          messageHandler(payload);
        }
      });
    }
    return rpc;
  }

  // .hutch/devkit/api/browser/hostSocketLimits.ts
  var HOST_SOCKET_PAYLOAD_LIMIT = 32 * 1024 * 1024;
  var HOST_SOCKET_BACKPRESSURE_LIMIT = 64 * 1024 * 1024;
  function canQueueHostSocketPacket(bytes, bufferedBytes) {
    return bytes <= HOST_SOCKET_PAYLOAD_LIMIT && bufferedBytes + bytes <= HOST_SOCKET_BACKPRESSURE_LIMIT;
  }

  // .hutch/devkit/api/browser/index.ts
  var WEBVIEW_ID = window.__electrobunWebviewId;

  class Electroview {
    hostSocket;
    hostSocketCanSend = false;
    pendingHostSocketMessages = [];
    flushingHostSocketMessages = false;
    hostSocketSendQueue = [];
    flushingHostSocketSendQueue = false;
    linuxHostSocketDispatchTail = Promise.resolve();
    rpc;
    rpcHandler;
    carrots = {
      invoke: (carrotId, method, params, options) => this.invokeCarrot(carrotId, method, params, options)
    };
    constructor(config) {
      this.rpc = config.rpc;
      this.init();
    }
    init() {
      this.initSocketToHost();
      const hostMessageHandler = this.receiveMessageFromHost.bind(this);
      window.__electrobun.receiveMessageFromHost = hostMessageHandler;
      window.__electrobun.receiveMessageFromBun = hostMessageHandler;
      if (this.rpc) {
        this.rpc.setTransport(this.createTransport());
      }
      const pendingMessages = window.__electrobunPendingHostMessages;
      if (pendingMessages?.length) {
        window.__electrobunPendingHostMessages = [];
        for (const message of pendingMessages) {
          hostMessageHandler(message);
        }
      }
    }
    initSocketToHost() {
      const hostSocketPort = window.__electrobunHostSocketPort ?? window.__electrobunRpcSocketPort;
      if (!hostSocketPort || !WEBVIEW_ID || !window.__electrobunHostSocketToken) {
        return;
      }
      const socket = new WebSocket(`ws://127.0.0.1:${hostSocketPort}/socket?webviewId=${WEBVIEW_ID}`, `electrobun-rpc.${window.__electrobunHostSocketToken}`);
      this.hostSocket = socket;
      socket.addEventListener("open", () => {
        this.hostSocketCanSend = true;
        this.flushPendingHostSocketMessages();
      });
      socket.addEventListener("message", async (event) => {
        const message = event.data;
        if (typeof message === "string") {
          try {
            const packet = JSON.parse(message);
            this.hostSocketCanSend = true;
            if (typeof packet?.encryptedData === "string" && typeof packet?.iv === "string" && typeof packet?.tag === "string") {
              if (window.__electrobunPlatform === "linux") {
                const decodedMessage = window.__electrobun_decrypt(packet.encryptedData, packet.iv, packet.tag).then((decrypted) => JSON.parse(decrypted));
                this.queueLinuxHostSocketDispatch(decodedMessage);
                return;
              }
              const decrypted = await window.__electrobun_decrypt(packet.encryptedData, packet.iv, packet.tag);
              this.rpcHandler?.(JSON.parse(decrypted));
            } else {
              this.rpcHandler?.(packet);
            }
          } catch (err) {
            console.error("Error parsing bun message:", err);
          }
        } else if (message instanceof Blob) {} else {
          console.error("UNKNOWN DATA TYPE RECEIVED:", event.data);
        }
      });
      socket.addEventListener("error", (event) => {
        this.hostSocketCanSend = false;
        console.error("Socket error:", event);
      });
      socket.addEventListener("close", (_event) => {
        this.hostSocketCanSend = false;
        this.flushHostMessagesViaFallback(this.pendingHostSocketMessages);
        this.flushHostMessagesViaFallback(this.hostSocketSendQueue);
      });
    }
    queueLinuxHostSocketDispatch(decodedMessage) {
      const settledMessage = decodedMessage.then((value) => ({ status: "fulfilled", value }), (reason) => ({ status: "rejected", reason }));
      this.linuxHostSocketDispatchTail = this.linuxHostSocketDispatchTail.then(async () => {
        const result = await settledMessage;
        if (result.status === "rejected") {
          console.error("Error parsing bun message:", result.reason);
          return;
        }
        this.rpcHandler?.(result.value);
      }).catch((err) => {
        console.error("Error parsing bun message:", err);
      });
    }
    createTransport() {
      const that = this;
      return {
        send(message) {
          try {
            const messageString = JSON.stringify(message);
            return that.sendMessageToHost(messageString);
          } catch (error) {
            console.error("host: failed to serialize message to webview", error);
          }
        },
        registerHandler(handler) {
          that.rpcHandler = handler;
        }
      };
    }
    sendMessageToHost(msg) {
      return new Promise((markSent) => {
        const queuedMessage = { message: msg, markSent };
        if (this.canSendToHostSocket()) {
          this.hostSocketSendQueue.push(queuedMessage);
          this.flushHostSocketSendQueue();
          return;
        }
        if (this.hostSocket?.readyState === WebSocket.CONNECTING) {
          this.pendingHostSocketMessages.push(queuedMessage);
          return;
        }
        this.sendMessageToHostViaFallback(queuedMessage);
      });
    }
    canSendToHostSocket() {
      return this.hostSocketCanSend && this.hostSocket?.readyState === WebSocket.OPEN;
    }
    async sendMessageToHostSocket(msg) {
      if (!this.canSendToHostSocket()) {
        return false;
      }
      try {
        const socket = this.hostSocket;
        if (msg.length > HOST_SOCKET_PAYLOAD_LIMIT)
          return false;
        if (window.__electrobunPlaintextHostSocket) {
          const plaintextBytes = new TextEncoder().encode(msg).byteLength;
          if (!canQueueHostSocketPacket(plaintextBytes, socket.bufferedAmount))
            return false;
          socket.send(msg);
          return true;
        }
        const { encryptedData, iv, tag } = await window.__electrobun_encrypt(msg);
        const encryptedPacket = {
          encryptedData,
          iv,
          tag
        };
        const encryptedPacketString = JSON.stringify(encryptedPacket);
        if (socket !== this.hostSocket || !this.canSendToHostSocket() || !canQueueHostSocketPacket(encryptedPacketString.length, socket.bufferedAmount))
          return false;
        socket.send(encryptedPacketString);
        return true;
      } catch (error) {
        console.error("Error sending message to host via socket:", error);
        return false;
      }
    }
    sendMessageToHostViaFallback(queuedMessage) {
      try {
        window.__electrobunHostBridge?.postMessage(queuedMessage.message);
      } catch (error) {
        console.error("Error sending message to host via native bridge:", error);
      } finally {
        queuedMessage.markSent();
      }
    }
    flushHostMessagesViaFallback(queue) {
      while (queue.length > 0) {
        this.sendMessageToHostViaFallback(queue.shift());
      }
    }
    async flushHostSocketSendQueue() {
      if (this.flushingHostSocketSendQueue) {
        return;
      }
      this.flushingHostSocketSendQueue = true;
      try {
        while (this.hostSocketSendQueue.length > 0 && this.canSendToHostSocket()) {
          const queuedMessage = this.hostSocketSendQueue[0];
          this.hostSocketSendQueue.shift();
          if (!await this.sendMessageToHostSocket(queuedMessage.message)) {
            this.sendMessageToHostViaFallback(queuedMessage);
          } else {
            queuedMessage.markSent();
          }
        }
      } finally {
        this.flushingHostSocketSendQueue = false;
      }
    }
    async flushPendingHostSocketMessages() {
      if (this.flushingHostSocketMessages) {
        return;
      }
      this.flushingHostSocketMessages = true;
      try {
        while (this.pendingHostSocketMessages.length > 0) {
          const queuedMessage = this.pendingHostSocketMessages.shift();
          this.hostSocketSendQueue.push(queuedMessage);
        }
        await this.flushHostSocketSendQueue();
      } finally {
        this.flushingHostSocketMessages = false;
      }
    }
    receiveMessageFromHost(msg) {
      if (this.rpcHandler) {
        this.rpcHandler(msg);
      }
    }
    async invokeCarrot(carrotId, method, params, options) {
      const requestProxy = this.rpc?.request;
      if (!requestProxy || typeof requestProxy.invokeCarrot !== "function") {
        throw new Error("Renderer carrot invocation is not available in this Electrobun host.");
      }
      return requestProxy.invokeCarrot({
        carrotId,
        method,
        params,
        windowId: options?.windowId
      });
    }
    static defineRPC(config) {
      return defineElectrobunRPC("webview", {
        ...config,
        extraRequestHandlers: {
          evaluateJavascriptWithResponse: ({ script }) => {
            return new Promise((resolve) => {
              try {
                const resultFunction = new Function(script);
                const result = resultFunction();
                if (result instanceof Promise) {
                  result.then((resolvedResult) => {
                    resolve(resolvedResult);
                  }).catch((error) => {
                    console.error("bun: async script execution failed", error);
                    resolve(String(error));
                  });
                } else {
                  resolve(result);
                }
              } catch (error) {
                console.error("bun: failed to eval script", error);
                resolve(String(error));
              }
            });
          }
        }
      });
    }
  }

  // src/preload/webviewPolyfill.ts
  var trackedElements = new WeakSet;
  var elementsByTabId = new Map;
  var tabIdFor = (el) => {
    const container = el.closest("[data-preview-viewport]");
    return container === null ? null : container.getAttribute("data-preview-viewport");
  };
  var rectFor = (el) => {
    const rect = el.getBoundingClientRect();
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height))
    };
  };
  var installWebviewPolyfill = (bridgeRequest, subscribe) => {
    const style = document.createElement("style");
    style.textContent = "webview{display:block;object-fit:contain}";
    document.documentElement.appendChild(style);
    const attach = async (el) => {
      if (trackedElements.has(el))
        return;
      const tabId = tabIdFor(el);
      const partition = el.getAttribute("partition");
      if (tabId === null || partition === null || partition.length === 0)
        return;
      trackedElements.add(el);
      elementsByTabId.set(tabId, el);
      const url = el.getAttribute("src");
      try {
        const result = await bridgeRequest("previewAttach", {
          tabId,
          rect: rectFor(el),
          url,
          partition
        });
        const target = el;
        target.getWebContentsId = () => result.webContentsId;
        el.dispatchEvent(new Event("did-attach"));
        requestAnimationFrame(() => el.dispatchEvent(new Event("dom-ready")));
        observe(el, tabId);
      } catch (error) {
        trackedElements.delete(el);
        console.error("[t3-bridge] previewAttach failed", error);
      }
    };
    const observe = (el, tabId) => {
      let lastRect = rectFor(el);
      const push = () => {
        if (!el.isConnected) {
          elementsByTabId.delete(tabId);
          bridgeRequest("previewDetach", { tabId });
          observer.disconnect();
          return;
        }
        const rect = rectFor(el);
        if (rect.x !== lastRect.x || rect.y !== lastRect.y || rect.width !== lastRect.width || rect.height !== lastRect.height) {
          lastRect = rect;
          bridgeRequest("previewGeometry", { tabId, rect });
        }
      };
      const observer = new ResizeObserver(push);
      observer.observe(el);
      window.addEventListener("scroll", push, true);
      window.addEventListener("resize", push);
      el.addEventListener("pointerdown", () => el.dispatchEvent(new Event("focus")));
      const interval = setInterval(() => {
        if (!el.isConnected) {
          clearInterval(interval);
          return;
        }
        push();
      }, 500);
    };
    subscribe("preview-guest-pointer-down", (payload) => {
      if (typeof payload?.tabId !== "string")
        return;
      const el = elementsByTabId.get(payload.tabId);
      if (el === undefined)
        return;
      const event = new Event("ipc-message");
      Object.defineProperty(event, "channel", { value: "preview:pointer-down" });
      el.dispatchEvent(event);
    });
    const scan = () => {
      for (const el of document.querySelectorAll("webview")) {
        attach(el);
      }
    };
    const mutationObserver = new MutationObserver(scan);
    mutationObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"]
    });
    scan();
    console.log("[t3-bridge] webview polyfill installed");
  };

  // src/preload/bridge.ts
  var listenersByEvent = new Map;
  var dispatchEvent = (event, payload) => {
    const listeners = listenersByEvent.get(event);
    if (listeners === undefined)
      return;
    for (const listener of listeners) {
      try {
        listener(payload);
      } catch (error) {
        console.error("desktopBridge listener error", error);
      }
    }
  };
  var rpc = Electroview.defineRPC({
    maxRequestTime: 30000,
    handlers: {
      requests: {},
      messages: {
        desktopBridgeEvent: ({ event, payload }) => {
          dispatchEvent(event, payload);
        }
      }
    }
  });
  var electrobun = new Electroview({ rpc });
  console.log("[t3-bridge] preload alive");
  var bridgeRequest = (method, params) => electrobun.rpc.request.desktopBridge({ method, params });
  var bytesToBase64 = (bytes) => {
    let binary = "";
    for (let index = 0;index < bytes.length; index += 32768) {
      binary += String.fromCharCode(...bytes.subarray(index, index + 32768));
    }
    return btoa(binary);
  };
  var base64ToBytes = (encoded) => {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0;index < binary.length; index++)
      bytes[index] = binary.charCodeAt(index);
    return bytes;
  };
  var subscribe = (event, listener) => {
    let listeners = listenersByEvent.get(event);
    if (listeners === undefined) {
      listeners = new Set;
      listenersByEvent.set(event, listeners);
      bridgeRequest("subscribe", { event });
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
    };
  };
  var clientPlatform = navigator.userAgent.includes("Mac") ? "darwin" : navigator.userAgent.includes("Windows") ? "win32" : "linux";
  var syncDefaults = {
    isCustomFrontend: false,
    getPrimaryPasteEnabled: true,
    getLocalEnvironmentEnabled: true,
    getWindowZoomFactor: 1
  };
  var invokeMethods = [
    "restoreBundledFrontend",
    "chooseCustomFrontend",
    "getDatabaseMigrationProgress",
    "restartAudioService",
    "setNotificationBadge",
    "revealWindow",
    "allowThreadPopout",
    "revealThreadPopout",
    "getLocalEnvironmentBearerToken",
    "setLocalEnvironmentEnabled",
    "getHostEnvironmentId",
    "getClientSettings",
    "setClientSettings",
    "requestSnapShotPermissions",
    "getSnapShotState",
    "setupSnapShot",
    "previewSnapShotConfig",
    "applySnapShotConfig",
    "checkSnapShotShortcut",
    "setSnapShotShortcutSuppressed",
    "listPendingSnapShots",
    "readSnapShot",
    "setSnapShotAnimationDestination",
    "dismissSnapShotAnimation",
    "acknowledgeSnapShot",
    "getConnectionCatalog",
    "setConnectionCatalog",
    "discoverSshHosts",
    "resolveSshHost",
    "ensureSshEnvironment",
    "releaseSshTunnelClaim",
    "disconnectSshEnvironment",
    "fetchSshEnvironmentDescriptor",
    "bootstrapSshBearerSession",
    "fetchSshSessionState",
    "resolveSshPasswordPrompt",
    "getServerExposureState",
    "setServerExposureMode",
    "setTailscaleServeEnabled",
    "getAdvertisedEndpoints",
    "getWslState",
    "setWslBackendEnabled",
    "setWslDistro",
    "setWslOnly",
    "pickFolder",
    "toLocalBackendPath",
    "pickProjectFavicon",
    "pickThemeFiles",
    "setTheme",
    "showContextMenu",
    "receiveProviderAuthCallback",
    "cancelProviderAuthCallback",
    "startFileDrag",
    "openExternal",
    "checkSystemPermission",
    "openSystemSettings",
    "probeRemoteEditors",
    "pasteAsText",
    "getUpdateState",
    "setUpdateChannel",
    "checkForUpdate",
    "downloadUpdate",
    "installUpdate"
  ];
  var eventSubscriptions = {
    onNotificationBadgeClear: "notification-badge-clear",
    onTrackpadScrollBegin: "trackpad-scroll-begin",
    onTrackpadScrollEnd: "trackpad-scroll-end",
    onSshPasswordPrompt: "ssh-password-prompt",
    onSshPasswordPromptSettled: "ssh-password-prompt-settled",
    onMenuAction: "menu-action",
    onSnapShotEvent: "snap-shot-event",
    onQuitShortcut: "quit-shortcut",
    onWindowFullscreenStateChange: "window-fullscreen-state",
    onUpdateState: "update-state"
  };
  var windowFullscreenState = false;
  subscribe("window-fullscreen-state", (payload) => {
    windowFullscreenState = payload === true;
  });
  var showDomContextMenu = (items, position) => new Promise((resolve) => {
    if (!Array.isArray(items) || items.length === 0) {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled)
        return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const root = document.createElement("div");
    root.setAttribute("data-t3-context-menu", "");
    root.style.cssText = "position:fixed;z-index:2147483647;min-width:220px;max-width:360px;padding:4px;" + "border:1px solid rgba(128,128,128,.45);border-radius:8px;background:Canvas;" + "color:CanvasText;box-shadow:0 12px 32px rgba(0,0,0,.28);font:13px system-ui;user-select:none";
    const x = Math.max(4, Math.min(position?.x ?? 0, window.innerWidth - 240));
    const y = Math.max(4, Math.min(position?.y ?? 0, window.innerHeight - 120));
    root.style.left = `${x}px`;
    root.style.top = `${y}px`;
    const itemButton = (item, depth) => {
      if (item.separatorBefore) {
        const separator = document.createElement("div");
        separator.style.cssText = "height:1px;margin:4px 6px;background:rgba(128,128,128,.35)";
        root.appendChild(separator);
      }
      const row = document.createElement("button");
      row.type = "button";
      row.disabled = item.disabled === true || item.header === true;
      row.style.cssText = `display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;border:0;border-radius:5px;` + `padding:6px 8px 6px ${8 + depth * 16}px;background:transparent;color:inherit;text-align:left;font:inherit;` + (row.disabled ? "opacity:.48" : "cursor:default") + (item.destructive === true ? ";color:#d43d3d" : "");
      if (item.checked === true) {
        const check = document.createElement("span");
        check.textContent = "✓";
        check.style.width = "14px";
        row.appendChild(check);
      } else if (item.iconImage !== undefined) {
        const icon = document.createElement("img");
        icon.src = item.iconImage;
        icon.style.cssText = "width:14px;height:14px;object-fit:contain";
        row.appendChild(icon);
      } else {
        const spacer = document.createElement("span");
        spacer.style.width = "14px";
        row.appendChild(spacer);
      }
      const label = document.createElement("span");
      label.textContent = item.label;
      label.style.cssText = "flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
      row.appendChild(label);
      if (item.detail !== undefined) {
        const detail = document.createElement("span");
        detail.textContent = item.detail;
        detail.style.cssText = "opacity:.55;font-size:11px;margin-left:16px";
        row.appendChild(detail);
      }
      if (item.children !== undefined && item.children.length > 0) {
        const arrow = document.createElement("span");
        arrow.textContent = "›";
        row.appendChild(arrow);
      }
      row.addEventListener("mouseenter", () => {
        if (!row.disabled)
          row.style.background = "color-mix(in srgb, Highlight 18%, transparent)";
      });
      row.addEventListener("mouseleave", () => {
        row.style.background = "transparent";
      });
      row.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (row.disabled)
          return;
        if (item.children === undefined || item.children.length === 0)
          finish(item.id);
      });
      root.appendChild(row);
      for (const child of item.children ?? [])
        itemButton(child, depth + 1);
    };
    for (const item of items)
      itemButton(item, 0);
    const onPointerDown = (event) => {
      if (!root.contains(event.target))
        finish(null);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape")
        finish(null);
    };
    const cleanup = () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      root.remove();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.documentElement.appendChild(root);
  });
  var bridge = {
    connectConfig: null,
    getClientPlatform: () => clientPlatform,
    getWindowFullscreenState: () => windowFullscreenState,
    getAppBranding: () => null,
    getRelayTelemetryEnabled: () => null,
    getSystemLocale: () => navigator.language ?? null,
    getPreferredSystemLanguages: () => navigator.languages ?? [],
    getLocalEnvironmentBootstraps: () => globalThis.__T3_LOCAL_ENVIRONMENT_BOOTSTRAPS__ ?? [],
    getPathForFile: (file) => file.path ?? "",
    ...Object.fromEntries(Object.entries(syncDefaults).map(([name, value]) => [name, () => value])),
    ...Object.fromEntries(invokeMethods.map((name) => [
      name,
      (...args) => bridgeRequest(name, args.length === 1 ? args[0] : args)
    ])),
    ...Object.fromEntries(Object.entries(eventSubscriptions).map(([name, event]) => [
      name,
      (listener) => subscribe(event, listener)
    ])),
    readMedia: async (url) => {
      const result = await bridgeRequest("readMedia", url);
      if (result === null)
        return null;
      return { ...result, data: base64ToBytes(result.data) };
    },
    writeClipboardPng: (png) => bridgeRequest("writeClipboardPng", bytesToBase64(new Uint8Array(png))),
    showContextMenu: (itemsOrArgs, position) => {
      const args = Array.isArray(itemsOrArgs) && itemsOrArgs.length > 0 && Array.isArray(itemsOrArgs[0]) ? itemsOrArgs : [itemsOrArgs, position];
      return showDomContextMenu(args[0] ?? [], args[1]);
    },
    cliCommand: {
      getState: () => bridgeRequest("cliCommand.getState", undefined),
      install: () => bridgeRequest("cliCommand.install", undefined),
      uninstall: () => bridgeRequest("cliCommand.uninstall", undefined),
      addToPath: () => bridgeRequest("cliCommand.addToPath", undefined)
    },
    webLinks: {
      setReady: (ready) => bridgeRequest("webLinks.setReady", ready),
      onOpen: (listener) => subscribe("web-link-open", listener)
    },
    appActivation: {
      setReady: (ready) => bridgeRequest("appActivation.setReady", ready),
      complete: (response) => bridgeRequest("appActivation.complete", response),
      onRequest: (listener) => subscribe("app-activation-request", listener)
    },
    appleSpeech: {
      supportedLocales: () => bridgeRequest("appleSpeech.supportedLocales", undefined),
      prepare: (locale) => bridgeRequest("appleSpeech.prepare", locale),
      transcribe: (input) => bridgeRequest("appleSpeech.transcribe", input)
    },
    preview: new Proxy({
      onStateChange: (listener) => subscribe("preview-state-change", (payload) => listener(payload.tabId, payload.state)),
      onPointerEvent: (listener) => subscribe("preview-pointer-event", listener),
      onOpenLink: (listener) => subscribe("preview-open-link", listener),
      onFindResult: (listener) => subscribe("preview-find-result", listener),
      readArtifact: async (artifactId, maxBytes) => {
        const encoded = await bridgeRequest("preview.readArtifact", [artifactId, maxBytes]);
        return base64ToBytes(encoded);
      },
      onTunnelAccessRequest: (listener) => subscribe("preview-tunnel-access-request", listener),
      onPortForwards: (listener) => subscribe("preview-port-forwards", listener),
      pictureInPicture: {
        close: (tabId) => bridgeRequest("preview.pictureInPicture.close", tabId)
      },
      recording: {
        onInput: (listener) => subscribe("preview-recording-input", listener),
        startScreencast: (tabId) => bridgeRequest("preview.recording.startScreencast", tabId),
        stopScreencast: (tabId) => bridgeRequest("preview.recording.stopScreencast", tabId),
        save: (tabId, mimeType, data) => bridgeRequest("preview.recording.save", [tabId, mimeType, bytesToBase64(new Uint8Array(data))])
      },
      annotationVoice: {
        onEvent: (listener) => subscribe("preview-annotation-voice", listener),
        update: (state) => bridgeRequest("preview.annotationVoice.update", state)
      }
    }, {
      get: (target, method) => target[method] ?? ((...args) => bridgeRequest(`preview.${String(method)}`, args.length === 1 ? args[0] : args))
    })
  };
  window.desktopBridge = bridge;
  installWebviewPolyfill(bridgeRequest, subscribe);
})();
