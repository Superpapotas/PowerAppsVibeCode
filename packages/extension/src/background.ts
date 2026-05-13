import { getSettings } from "./storage.js";
import {
  PROTOCOL_VERSION,
  type ClientMessage,
  type OperationPhase,
  type ServerMessage,
} from "./protocol.js";

console.info("[pavibe] background service worker starting");

type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "syncing"
  | "error";

interface State {
  ws: WebSocket | null;
  status: ConnectionStatus;
  operation: OperationSnapshot;
  reconnectTimer: number | null;
  reconnectAttempt: number;
  lastError: string | null;
}

interface OperationSnapshot {
  operationId: string | null;
  phase: OperationPhase;
  message: string | null;
  screenCount?: number;
}

const state: State = {
  ws: null,
  status: "disconnected",
  operation: {
    operationId: null,
    phase: "idle",
    message: null,
  },
  reconnectTimer: null,
  reconnectAttempt: 0,
  lastError: null,
};

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

function setStatus(status: ConnectionStatus, error?: string): void {
  state.status = status;
  state.lastError = error ?? (status === "error" ? state.lastError : null);
  void chrome.runtime
    .sendMessage({
      kind: "pavibe:status",
      status,
      error: state.lastError,
    })
    .catch(() => {
      // popup may be closed; that's fine.
    });
  void broadcastToContentScripts({
    kind: "pavibe:status",
    status,
    error: state.lastError,
  });
  void updateActionBadge(status);
}

function setOperation(
  patch: Partial<OperationSnapshot> & { phase: OperationPhase },
): void {
  state.operation = {
    operationId: patch.operationId ?? state.operation.operationId,
    phase: patch.phase,
    message: patch.message ?? null,
    screenCount: patch.screenCount,
  };
  void chrome.runtime
    .sendMessage({
      kind: "pavibe:operation",
      ...state.operation,
    })
    .catch(() => {
      // popup may be closed
    });
  const transient = patch.phase === "done" || patch.phase === "error";
  if (transient) {
    const finishedOperationId = state.operation.operationId;
    self.setTimeout(() => {
      if (state.operation.operationId !== finishedOperationId) return;
      state.operation = { operationId: null, phase: "idle", message: null };
      void chrome.runtime
        .sendMessage({ kind: "pavibe:operation", ...state.operation })
        .catch(() => {});
    }, 8000);
  }
}

async function updateActionBadge(status: ConnectionStatus): Promise<void> {
  const map: Record<ConnectionStatus, { text: string; color: string }> = {
    disconnected: { text: "", color: "#888888" },
    connecting: { text: "...", color: "#cc8800" },
    connected: { text: "✓", color: "#1a8a3a" },
    syncing: { text: "↑", color: "#1a8a3a" },
    error: { text: "!", color: "#b91c1c" },
  };
  const { text, color } = map[status];
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
}

async function broadcastToContentScripts(payload: unknown): Promise<void> {
  const tabs = await chrome.tabs.query({
    url: ["https://*.powerapps.com/*", "https://*.dynamics.com/*"],
  });
  for (const tab of tabs) {
    if (typeof tab.id !== "number") continue;
    chrome.tabs.sendMessage(tab.id, payload).catch(() => {
      // tab may not have content script ready
    });
  }
}

function scheduleReconnect(): void {
  if (state.reconnectTimer !== null) return;
  const delay = Math.min(
    RECONNECT_BASE_MS * 2 ** state.reconnectAttempt,
    RECONNECT_MAX_MS,
  );
  state.reconnectAttempt += 1;
  state.reconnectTimer = self.setTimeout(() => {
    state.reconnectTimer = null;
    void connect();
  }, delay);
}

async function connect(): Promise<void> {
  if (state.ws) {
    try {
      state.ws.close();
    } catch {
      /* noop */
    }
    state.ws = null;
  }
  const settings = await getSettings();
  if (!settings.token) {
    setStatus("disconnected", "no token configured");
    return;
  }
  setStatus("connecting");
  const url = `ws://${settings.host}:${settings.port}/?token=${encodeURIComponent(
    settings.token,
  )}`;
  let ws: WebSocket;
  try {
    ws = new WebSocket(url);
  } catch (err) {
    setStatus("error", `failed to open: ${(err as Error).message}`);
    scheduleReconnect();
    return;
  }
  state.ws = ws;
  ws.addEventListener("open", () => {
    state.reconnectAttempt = 0;
    setStatus("connected");
  });
  ws.addEventListener("close", (event) => {
    state.ws = null;
    setStatus(
      "disconnected",
      event.code === 1000 ? undefined : `closed (${event.code})`,
    );
    scheduleReconnect();
  });
  ws.addEventListener("error", () => {
    setStatus("error", "websocket error");
  });
  ws.addEventListener("message", (event) => {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(event.data as string) as ServerMessage;
    } catch {
      return;
    }
    if (msg.v !== PROTOCOL_VERSION) {
      sendToDaemon({
        v: PROTOCOL_VERSION,
        op: "error",
        reason: `protocol mismatch: got v${(msg as { v: number }).v}, expected v${PROTOCOL_VERSION}`,
      });
      return;
    }
    void handleServerMessage(msg);
  });
}

function sendToDaemon(message: ClientMessage): void {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  state.ws.send(JSON.stringify(message));
}

async function findStudioTabs(): Promise<chrome.tabs.Tab[]> {
  return chrome.tabs.query({
    url: ["https://*.powerapps.com/*", "https://*.dynamics.com/*"],
  });
}

async function applyToAllFrames(
  tabId: number,
  payload: { kind: "pavibe:apply"; message: ServerMessage },
): Promise<{ ok: boolean; reason?: string }> {
  let frames: chrome.webNavigation.GetAllFrameResultDetails[] = [];
  try {
    frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  } catch (err) {
    console.warn("[pavibe] getAllFrames failed", err);
  }
  console.info(
    "[pavibe] dispatching to frames",
    frames.map((f) => ({ frameId: f.frameId, url: f.url })),
  );
  const results = await Promise.all(
    (frames.length > 0 ? frames : [{ frameId: 0 } as { frameId: number }]).map(
      async (frame) => {
        try {
          const reply = (await chrome.tabs.sendMessage(tabId, payload, {
            frameId: frame.frameId,
          })) as { ok: boolean; reason?: string } | undefined;
          return { frameId: frame.frameId, reply };
        } catch (err) {
          return {
            frameId: frame.frameId,
            reply: { ok: false, reason: (err as Error).message },
          };
        }
      },
    ),
  );
  console.info("[pavibe] frame apply results", results);
  const ok = results.find((r) => r.reply?.ok);
  if (ok) return { ok: true };
  const firstErr = results.find((r) => r.reply?.reason);
  return {
    ok: false,
    reason: firstErr?.reply?.reason ?? "no frame applied the change",
  };
}

async function handleServerMessage(msg: ServerMessage): Promise<void> {
  switch (msg.op) {
    case "hello":
      console.info("[pavibe] daemon hello", msg);
      return;
    case "ping":
      sendToDaemon({ v: PROTOCOL_VERSION, op: "pong" });
      return;
    case "validation_error":
      console.warn("[pavibe] validation_error", msg);
      void broadcastToContentScripts({
        kind: "pavibe:validation_error",
        screen: msg.screen,
        path: msg.path,
        issues: msg.issues,
      });
      return;
    case "operation_status":
      setOperation({
        operationId: msg.operationId,
        phase: msg.phase,
        message: msg.message ?? null,
        screenCount: msg.screenCount,
      });
      return;
    case "push_app": {
      setOperation({
        operationId: msg.operationId,
        phase: "applying",
        message: `Applying ${msg.screenCount} local screen(s) to Studio`,
        screenCount: msg.screenCount,
      });
      const tabs = await findStudioTabs();
      const target = tabs.find((t) => t.active) ?? tabs[0];
      if (!target || typeof target.id !== "number") {
        const reason = "no Power Apps Studio tab is open";
        sendToDaemon({ v: PROTOCOL_VERSION, op: "error", id: msg.id, reason });
        setOperation({ operationId: msg.operationId, phase: "error", message: reason });
        return;
      }
      const reply = await applyToAllFrames(target.id, {
        kind: "pavibe:apply",
        message: msg,
      });
      if (reply.ok) {
        sendToDaemon({ v: PROTOCOL_VERSION, op: "ack", id: msg.id });
        setOperation({
          operationId: msg.operationId,
          phase: "done",
          message: `Pushed ${msg.screenCount} screen(s) to Studio`,
          screenCount: msg.screenCount,
        });
      } else {
        const reason = reply.reason ?? "no frame applied";
        sendToDaemon({ v: PROTOCOL_VERSION, op: "error", id: msg.id, reason });
        setOperation({ operationId: msg.operationId, phase: "error", message: reason });
      }
      return;
    }
    case "clean_screens":
    case "update_control":
    case "update_screen":
    case "remove_control": {
      // Serialize applies so a burst (clean_screens followed by N
      // update_screens, or multiple update_controls) doesn't race
      // multiple DOM-driving operations against Studio.
      enqueueApply(() => applyOne(msg));
      return;
    }
  }
}

let applyChain: Promise<void> = Promise.resolve();

function enqueueApply(work: () => Promise<void>): void {
  applyChain = applyChain.then(work).catch((err) => {
    console.error("[pavibe] apply queue error", err);
  });
}

async function applyOne(
  msg: Extract<
    ServerMessage,
    {
      op:
        | "update_control"
        | "update_screen"
        | "remove_control"
        | "clean_screens";
    }
  >,
): Promise<void> {
  setStatus("syncing");
  const tabs = await findStudioTabs();
  const target = tabs.find((t) => t.active) ?? tabs[0];
  if (!target || typeof target.id !== "number") {
    sendToDaemon({
      v: PROTOCOL_VERSION,
      op: "error",
      id: msg.id,
      reason: "no Power Apps Studio tab is open",
    });
    setStatus("connected");
    return;
  }
  const reply = await applyToAllFrames(target.id, {
    kind: "pavibe:apply",
    message: msg,
  });
  if (reply.ok) {
    sendToDaemon({ v: PROTOCOL_VERSION, op: "ack", id: msg.id });
  } else {
    sendToDaemon({
      v: PROTOCOL_VERSION,
      op: "error",
      id: msg.id,
      reason: reply.reason ?? "no frame applied",
    });
  }
  setStatus("connected");
}

// MV3 service workers go idle after ~30s of inactivity, which kills our
// WebSocket. We force the SW to stay alive by registering a chrome.alarm
// that fires every 30s. The alarm callback is enough activity to reset
// the idle timer; we also use it to ensure the WS is still connected.
const KEEPALIVE_ALARM = "pavibe-keepalive";

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void connect();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void connect();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    sendToDaemon({ v: PROTOCOL_VERSION, op: "pong" });
  } else if (state.status !== "connecting") {
    void connect();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;
  const kind = (message as { kind?: string }).kind;
  switch (kind) {
    case "pavibe:reconnect":
      void connect();
      sendResponse({ ok: true });
      return false;
    case "pavibe:status:get":
      sendResponse({
        kind: "pavibe:status",
        status: state.status,
        error: state.lastError,
        operation: state.operation,
      });
      return false;
    case "pavibe:pull_from_studio": {
      const m = message as { operationId?: string; yaml?: string; source?: string };
      const operationId = m.operationId ?? crypto.randomUUID();
      void handlePullFromStudio(operationId, m.yaml, m.source).then(sendResponse);
      return true; // async
    }
    case "pavibe:push_to_studio": {
      const m = message as { operationId?: string };
      const operationId = m.operationId ?? crypto.randomUUID();
      void handlePushToStudio(operationId).then(sendResponse);
      return true; // async
    }
    case "pavibe:has_debugger_permission": {
      void chrome.permissions
        .contains({ permissions: ["debugger"] })
        .then((ok) => sendResponse({ ok }));
      return true;
    }
    case "pavibe:request_debugger_permission": {
      void chrome.permissions
        .request({ permissions: ["debugger"] })
        .then((granted) => sendResponse({ granted }))
        .catch((err) => sendResponse({ granted: false, reason: String(err) }));
      return true;
    }
    case "pavibe:trusted_ctrl_v": {
      void handleTrustedCtrlV().then(sendResponse);
      return true;
    }
    case "pavibe:trusted_key": {
      const m = message as {
        key?: string;
        code?: string;
        vk?: number;
      };
      void handleTrustedKey(m.key ?? "", m.code ?? "", m.vk ?? 0).then(sendResponse);
      return true;
    }
    case "pavibe:watch_studio_setting": {
      const enabled = !!(message as { enabled?: boolean }).enabled;
      if (enabled) startWatchStudio();
      else stopWatchStudio();
      // Also relay to content scripts so the iframe knows to attach/remove
      // its Ctrl+S listener.
      void broadcastToContentScripts({
        kind: "pavibe:watch_studio_setting",
        enabled,
      });
      sendResponse({ ok: true });
      return false;
    }
    case "pavibe:auto_pull": {
      void autoPull("content-ctrl-s").then(sendResponse);
      return true;
    }
    default:
      return false;
  }
});

const WATCH_ALARM = "pavibe-watch-studio";

function startWatchStudio(): void {
  // Periodic fallback in case the user changes something in Studio without
  // pressing Ctrl+S. Every 30s the extension pulls the current app state.
  chrome.alarms.create(WATCH_ALARM, {
    periodInMinutes: 0.5,
  });
  console.info("[pavibe] watch-studio alarm armed (30s)");
}

function stopWatchStudio(): void {
  void chrome.alarms.clear(WATCH_ALARM);
  console.info("[pavibe] watch-studio alarm cleared");
}

// Resume on SW startup if the user had enabled it.
chrome.runtime.onStartup.addListener(() => {
  void getSettings().then((s) => {
    if (s.watchStudio) startWatchStudio();
  });
});
chrome.runtime.onInstalled.addListener(() => {
  void getSettings().then((s) => {
    if (s.watchStudio) startWatchStudio();
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCH_ALARM) void autoPull("alarm");
});

let lastAutoPull = 0;
const AUTO_PULL_MIN_GAP_MS = 5000;

async function autoPull(
  trigger: string,
): Promise<{ ok: boolean; reason?: string }> {
  const now = Date.now();
  if (now - lastAutoPull < AUTO_PULL_MIN_GAP_MS) {
    return { ok: false, reason: "rate-limited" };
  }
  const settings = await getSettings();
  if (!settings.watchStudio) return { ok: false, reason: "watch disabled" };
  lastAutoPull = now;
  const operationId = `watch-${trigger}-${now}`;
  console.info(`[pavibe] auto-pull (${trigger})`);
  return handlePullFromStudio(operationId);
}

async function handleTrustedCtrlV(): Promise<{ ok: boolean; reason?: string }> {
  const hasDebugger = await chrome.permissions.contains({
    permissions: ["debugger"],
  });
  if (!hasDebugger) return { ok: false, reason: "no debugger permission" };
  const tabs = await findStudioTabs();
  const target = tabs.find((t) => t.active) ?? tabs[0];
  if (!target || typeof target.id !== "number") {
    return { ok: false, reason: "no Studio tab open" };
  }
  try {
    await dispatchTrustedCtrlV(target.id);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

async function handleTrustedKey(
  key: string,
  code: string,
  vk: number,
): Promise<{ ok: boolean; reason?: string }> {
  if (!key || !code || !vk) {
    return { ok: false, reason: "invalid key spec" };
  }
  const hasDebugger = await chrome.permissions.contains({
    permissions: ["debugger"],
  });
  if (!hasDebugger) return { ok: false, reason: "no debugger permission" };
  const tabs = await findStudioTabs();
  const target = tabs.find((t) => t.active) ?? tabs[0];
  if (!target || typeof target.id !== "number") {
    return { ok: false, reason: "no Studio tab open" };
  }
  try {
    await dispatchTrustedKey(target.id, key, code, vk);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

async function handlePullFromStudio(
  operationId: string,
  clipboardYaml?: string,
  clipboardSource?: string,
): Promise<{
  ok: boolean;
  reason?: string;
  screenCount?: number;
}> {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    setOperation({ operationId, phase: "error", message: "daemon not connected" });
    return { ok: false, reason: "daemon not connected" };
  }
  setOperation({
    operationId,
    phase: "pulling",
    message: "Capturing Studio app YAML",
  });
  if (clipboardYaml && looksLikeAppYaml(clipboardYaml)) {
    setOperation({
      operationId,
      phase: "writing",
      message: "Sending clipboard app YAML to daemon",
      screenCount: countScreensInAppYaml(clipboardYaml),
    });
    sendToDaemon({
      v: PROTOCOL_VERSION,
      op: "studio_pull",
      operationId,
      yaml: clipboardYaml,
      source: clipboardSource ?? "popup-clipboard",
    });
    return { ok: true, screenCount: countScreensInAppYaml(clipboardYaml) };
  }
  const tabs = await findStudioTabs();
  const target = tabs.find((t) => t.active) ?? tabs[0];
  if (!target || typeof target.id !== "number") {
    setOperation({
      operationId,
      phase: "error",
      message: "no Power Apps Studio tab open",
    });
    return { ok: false, reason: "no Power Apps Studio tab open" };
  }
  let frames: chrome.webNavigation.GetAllFrameResultDetails[] = [];
  try {
    frames = (await chrome.webNavigation.getAllFrames({ tabId: target.id })) ?? [];
  } catch {
    /* ignore */
  }
  const targets: { frameId: number }[] =
    frames.length > 0 ? frames : [{ frameId: 0 }];

  const trustedCopy = await pullViaDebuggerCopy(target.id, targets);
  if (trustedCopy.ok) {
    setOperation({
      operationId,
      phase: "writing",
      message: "Sending captured app YAML to daemon",
      screenCount: countScreensInAppYaml(trustedCopy.yaml),
    });
    sendToDaemon({
      v: PROTOCOL_VERSION,
      op: "studio_pull",
      operationId,
      yaml: trustedCopy.yaml,
      source: trustedCopy.source ?? "debugger-copy",
    });
    return { ok: true, screenCount: countScreensInAppYaml(trustedCopy.yaml) };
  }

  // Fallback: try every frame; pick the first one that captured full app YAML.
  let pulled: { yaml: string; source: string | null; warnings: string[] } | null = null;
  const warnings: string[] = [...trustedCopy.warnings];
  for (const frame of targets) {
    try {
      const reply = (await chrome.tabs.sendMessage(
        target.id,
        { kind: "pavibe:pull" },
        { frameId: frame.frameId },
      )) as
        | {
            ok: boolean;
            yaml: string | null;
            source: string | null;
            warnings: string[];
          }
        | undefined;
      if (reply?.ok && reply.yaml && looksLikeAppYaml(reply.yaml)) {
        pulled = { yaml: reply.yaml, source: reply.source, warnings: reply.warnings };
        console.info("[pavibe pull] captured from frame", frame.frameId, reply);
        break;
      }
      if (reply?.warnings?.length) {
        warnings.push(`frame ${frame.frameId}: ${reply.warnings.join("; ")}`);
      }
    } catch {
      /* frame did not respond */
    }
  }
  if (!pulled) {
    const reason =
      warnings[0] ??
      "no frame captured App YAML — select App, press Ctrl+C, then click Pull from Studio";
    setOperation({ operationId, phase: "error", message: reason });
    return {
      ok: false,
      reason,
    };
  }
  setOperation({
    operationId,
    phase: "writing",
    message: "Sending captured app YAML to daemon",
    screenCount: countScreensInAppYaml(pulled.yaml),
  });
  sendToDaemon({
    v: PROTOCOL_VERSION,
    op: "studio_pull",
    operationId,
    yaml: pulled.yaml,
    source: pulled.source ?? undefined,
  });
  return { ok: true, screenCount: countScreensInAppYaml(pulled.yaml) };
}

async function handlePushToStudio(operationId: string): Promise<{
  ok: boolean;
  reason?: string;
}> {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    setOperation({ operationId, phase: "error", message: "daemon not connected" });
    return { ok: false, reason: "daemon not connected" };
  }
  setOperation({
    operationId,
    phase: "writing",
    message: "Requesting local app package from daemon",
  });
  sendToDaemon({
    v: PROTOCOL_VERSION,
    op: "local_push_request",
    operationId,
  });
  return { ok: true };
}

async function pullViaDebuggerCopy(
  tabId: number,
  frames: { frameId: number }[],
): Promise<
  | { ok: true; yaml: string; source: string | null }
  | { ok: false; warnings: string[] }
> {
  const hasDebugger = await chrome.permissions.contains({
    permissions: ["debugger"],
  });
  if (!hasDebugger) {
    return {
      ok: false,
      warnings: ["trusted copy disabled (debugger permission not granted — click 'Enable trusted input' in the popup)"],
    };
  }
  const warnings: string[] = [];
  // Studio's clipboard reflects committed state, not pending formula-bar
  // edits. A trusted Ctrl+S flushes everything to the app model so the
  // subsequent Ctrl+C captures the user's latest typed values. This makes
  // the manual Pull button behave the same as "Ctrl+S then pull" — which
  // was the only flow that worked before.
  try {
    await dispatchTrustedCtrlS(tabId);
    await delay(400);
  } catch (err) {
    warnings.push(`pre-pull save dispatch failed: ${(err as Error).message}`);
  }
  for (const frame of frames) {
    let selected = false;
    try {
      const reply = (await chrome.tabs.sendMessage(
        tabId,
        { kind: "pavibe:select_app_for_copy" },
        { frameId: frame.frameId },
      )) as { ok: boolean; source: string | null; warnings: string[] } | undefined;
      if (!reply?.ok) {
        if (reply?.warnings?.length) {
          warnings.push(`frame ${frame.frameId} select: ${reply.warnings.join("; ")}`);
        }
        continue;
      }
      selected = true;
      await dispatchTrustedCtrlC(tabId);
      await delay(300);
      const read = (await chrome.tabs.sendMessage(
        tabId,
        { kind: "pavibe:read_app_clipboard" },
        { frameId: frame.frameId },
      )) as
        | {
            ok: boolean;
            yaml: string | null;
            source: string | null;
            warnings: string[];
          }
        | undefined;
      if (read?.ok && read.yaml && looksLikeAppYaml(read.yaml)) {
        console.info("[pavibe pull] debugger copy captured from frame", frame.frameId);
        return { ok: true, yaml: read.yaml, source: read.source ?? reply.source };
      }
      if (read?.warnings?.length) {
        warnings.push(`frame ${frame.frameId} read: ${read.warnings.join("; ")}`);
      }
    } catch (err) {
      warnings.push(
        `frame ${frame.frameId}${selected ? " copy/read" : " select"}: ${(err as Error).message}`,
      );
    }
  }
  return { ok: false, warnings };
}

const CTRL = {
  key: "Control",
  code: "ControlLeft",
  windowsVirtualKeyCode: 17,
  nativeVirtualKeyCode: 17,
} as const;

async function dispatchTrustedCombo(
  tabId: number,
  letterKey: string,
  letterCode: string,
  letterCodeNum: number,
): Promise<void> {
  const target: chrome.debugger.Debuggee = { tabId };
  await chrome.debugger.attach(target, "1.3");
  try {
    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      ...CTRL,
      modifiers: 2,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: letterKey,
      code: letterCode,
      windowsVirtualKeyCode: letterCodeNum,
      nativeVirtualKeyCode: letterCodeNum,
      modifiers: 2,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: letterKey,
      code: letterCode,
      windowsVirtualKeyCode: letterCodeNum,
      nativeVirtualKeyCode: letterCodeNum,
      modifiers: 2,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
      type: "keyUp",
      ...CTRL,
      modifiers: 0,
    });
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

async function dispatchTrustedCtrlC(tabId: number): Promise<void> {
  await dispatchTrustedCombo(tabId, "c", "KeyC", 67);
}

async function dispatchTrustedCtrlV(tabId: number): Promise<void> {
  await dispatchTrustedCombo(tabId, "v", "KeyV", 86);
}

async function dispatchTrustedCtrlS(tabId: number): Promise<void> {
  await dispatchTrustedCombo(tabId, "s", "KeyS", 83);
}

async function dispatchTrustedKey(
  tabId: number,
  key: string,
  code: string,
  vk: number,
): Promise<void> {
  const target: chrome.debugger.Debuggee = { tabId };
  await chrome.debugger.attach(target, "1.3");
  try {
    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers: 0,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers: 0,
    });
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function looksLikeAppYaml(text: string): boolean {
  return /^\s*Screens\s*:/m.test(text);
}

function countScreensInAppYaml(text: string): number {
  const screensAt = text.search(/^\s*Screens\s*:\s*$/m);
  if (screensAt < 0) return 0;
  const afterScreens = text.slice(screensAt).split("\n").slice(1);
  let count = 0;
  for (const line of afterScreens) {
    if (/^\S/.test(line)) break;
    if (/^ {2}[A-Za-z_][\w.-]*\s*:\s*$/.test(line)) count += 1;
  }
  return count;
}

// kick off
void connect();
