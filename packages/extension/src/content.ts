/**
 * Content script: runs inside the Power Apps Studio tab.
 * Owns the floating status pill UI, routes apply requests to studio.ts,
 * and exposes a "pull from Studio" entry point used by the popup.
 */
import {
  studioAdapter,
} from "./studio.js";
import { getSettings } from "./storage.js";

type StatusKind = "disconnected" | "connecting" | "connected" | "syncing" | "error";

const PILL_ID = "pavibe-status-pill";
const isTopFrame = window === window.top;

console.info(
  "[pavibe] content script loaded",
  { url: location.href, isTopFrame, frameDepth: framesUp() },
);

function framesUp(): number {
  let depth = 0;
  let w: Window = window;
  while (w !== w.parent && depth < 20) {
    w = w.parent;
    depth++;
  }
  return depth;
}

function ensurePill(): HTMLElement {
  let pill = document.getElementById(PILL_ID);
  if (pill) return pill;
  pill = document.createElement("div");
  pill.id = PILL_ID;
  Object.assign(pill.style, {
    position: "fixed",
    bottom: "12px",
    right: "12px",
    zIndex: "2147483647",
    padding: "6px 10px",
    fontFamily: "system-ui, sans-serif",
    fontSize: "12px",
    fontWeight: "500",
    borderRadius: "999px",
    background: "rgba(40, 40, 40, 0.85)",
    color: "white",
    pointerEvents: "none",
    transition: "background 200ms",
  } satisfies Partial<CSSStyleDeclaration>);
  pill.textContent = "PAVibe: idle";
  document.documentElement.appendChild(pill);
  return pill;
}

const PALETTES: Record<StatusKind, { bg: string; label: string }> = {
  disconnected: { bg: "rgba(80, 80, 80, 0.9)", label: "PAVibe: disconnected" },
  connecting: { bg: "rgba(180, 130, 30, 0.9)", label: "PAVibe: connecting" },
  connected: { bg: "rgba(26, 138, 58, 0.9)", label: "PAVibe: connected" },
  syncing: { bg: "rgba(26, 138, 58, 0.95)", label: "PAVibe: syncing…" },
  error: { bg: "rgba(180, 30, 30, 0.9)", label: "PAVibe: error" },
};

function setPillStatus(status: StatusKind, error: string | null): void {
  const pill = ensurePill();
  const palette = PALETTES[status];
  pill.style.background = palette.bg;
  pill.textContent = error ? `${palette.label} — ${error}` : palette.label;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;
  const kind = (message as { kind?: string }).kind;
  if (kind === "pavibe:status") {
    const m = message as { status: StatusKind; error: string | null };
    if (isTopFrame) setPillStatus(m.status, m.error);
    return false;
  }
  if (kind === "pavibe:validation_error") {
    if (isTopFrame) {
      const m = message as {
        screen: string;
        path: string[];
        issues: { property: string; message: string; excerpt: string }[];
      };
      const where =
        m.path.length > 0 ? `${m.screen}.${m.path.join(".")}` : m.screen;
      const first = m.issues[0];
      const summary = first
        ? `${first.property}: ${first.message}`
        : "validation failed";
      setPillStatus("error", `${where} — ${summary}`);
      console.warn(`[pavibe] validation error in ${where}:`, m.issues);
    }
    return false;
  }
  if (kind === "pavibe:apply") {
    const m = message as { message: Parameters<typeof studioAdapter.applyServerMessage>[0] };
    const tag = `[pavibe ${isTopFrame ? "top" : "iframe"}]`;
    const op = m.message.op;
    const inner = m.message as { screen?: string; path?: string[] };
    const path = inner.path ? inner.path.join(".") : (inner.screen ?? "");
    console.info(`${tag} APPLY ${op} ${path} (frame: ${location.host})`);
    studioAdapter.applyServerMessage(m.message)
      .then((res) => {
        console.info(
          `${tag} RESULT ${op} ${path}: ok=${res.ok}` +
            (res.reason ? ` reason="${res.reason}"` : ""),
        );
        sendResponse(res);
      })
      .catch((err) => {
        console.error(`${tag} THREW`, err);
        sendResponse({ ok: false, reason: String(err) });
      });
    return true; // async
  }
  if (kind === "pavibe:studio_state") {
    sendResponse(studioAdapter.detectStudioState());
    return false;
  }
  if (kind === "pavibe:capabilities") {
    studioAdapter
      .getCapabilities()
      .then(sendResponse)
      .catch((err) => sendResponse({ error: String(err) }));
    return true;
  }
  if (kind === "pavibe:select_app_for_copy") {
    studioAdapter
      .selectAppForCopy()
      .then(sendResponse)
      .catch((err) =>
        sendResponse({ ok: false, source: null, warnings: [String(err)] }),
      );
    return true;
  }
  if (kind === "pavibe:read_app_clipboard") {
    studioAdapter
      .readAppYamlFromClipboard("debugger-copy")
      .then(sendResponse)
      .catch((err) =>
        sendResponse({
          ok: false,
          yaml: null,
          source: null,
          warnings: [String(err)],
        }),
      );
    return true;
  }
  if (kind === "pavibe:pull") {
    studioAdapter.pullFullApp()
      .then((result) => {
        console.info(
          `[pavibe pull] frame ${isTopFrame ? "top" : "iframe"} captured ${result.yaml?.length ?? 0} chars from ${result.source ?? "<none>"}, ${result.warnings.length} warnings`,
        );
        sendResponse(result);
      })
      .catch((err) => {
        console.error("[pavibe pull] threw", err);
        sendResponse({ ok: false, yaml: null, source: null, warnings: [String(err)] });
      });
    return true; // async
  }
  return false;
});

if (isTopFrame) {
  ensurePill();
  setPillStatus("disconnected", null);
}

/* ---------------- Watch Studio (Ctrl+S → auto-pull) ---------------- */

let watchKeyHandler: ((e: KeyboardEvent) => void) | null = null;
let lastWatchPullAt = 0;
const WATCH_DEBOUNCE_MS = 1500;

function attachWatchListener(): void {
  if (watchKeyHandler) return;
  watchKeyHandler = (e: KeyboardEvent) => {
    // Studio's Save shortcut. We don't preventDefault — let Studio's own
    // save run first; we just observe and trigger a pull right after.
    const isSave =
      (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === "s";
    if (!isSave) return;
    const now = Date.now();
    if (now - lastWatchPullAt < WATCH_DEBOUNCE_MS) return;
    lastWatchPullAt = now;
    console.info("[pavibe watch] Ctrl+S — requesting auto-pull");
    chrome.runtime
      .sendMessage({ kind: "pavibe:auto_pull" })
      .catch(() => {
        /* sw may be cold */
      });
  };
  window.addEventListener("keydown", watchKeyHandler, { capture: true });
  console.info("[pavibe watch] Ctrl+S listener attached");
}

function detachWatchListener(): void {
  if (!watchKeyHandler) return;
  window.removeEventListener("keydown", watchKeyHandler, { capture: true });
  watchKeyHandler = null;
  console.info("[pavibe watch] Ctrl+S listener detached");
}

// Start the listener on load if the setting is on. Only useful in frames
// that have a Studio tree (top frame Ctrl+S typically still works because
// Studio's save runs at the top level too — listening in both frames is
// fine, the background's autoPull is rate-limited).
void getSettings().then((s) => {
  if (s.watchStudio) attachWatchListener();
});

chrome.runtime.onMessage.addListener((message) => {
  if (
    message &&
    typeof message === "object" &&
    (message as { kind?: string }).kind === "pavibe:watch_studio_setting"
  ) {
    if ((message as { enabled?: boolean }).enabled) attachWatchListener();
    else detachWatchListener();
  }
  return false;
});
