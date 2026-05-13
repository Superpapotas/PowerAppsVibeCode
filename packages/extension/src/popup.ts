import { getSettings, setSettings } from "./storage.js";

const hostInput = document.getElementById("host") as HTMLInputElement;
const portInput = document.getElementById("port") as HTMLInputElement;
const tokenInput = document.getElementById("token") as HTMLInputElement;
const saveBtn = document.getElementById("save") as HTMLButtonElement;
const pullBtn = document.getElementById("pull") as HTMLButtonElement;
const pushBtn = document.getElementById("push") as HTMLButtonElement;
const statusEl = document.getElementById("status") as HTMLDivElement;
const operationEl = document.getElementById("operation") as HTMLDivElement;
const trustedStatusEl = document.getElementById("trusted-status") as HTMLSpanElement;
const watchInput = document.getElementById("watch") as HTMLInputElement;

type OperationPhase =
  | "idle"
  | "pulling"
  | "writing"
  | "applying"
  | "done"
  | "error";

async function load(): Promise<void> {
  const s = await getSettings();
  hostInput.value = s.host;
  portInput.value = String(s.port);
  tokenInput.value = s.token;
  watchInput.checked = s.watchStudio;
}

function setStatusUi(status: string, error: string | null): void {
  statusEl.textContent = error ? `${status} — ${error}` : status;
  statusEl.className =
    "status " +
    (status === "connected"
      ? "ok"
      : status === "error" || status === "disconnected"
        ? "err"
        : "idle");
}

function setOperationUi(phase: OperationPhase, message: string | null): void {
  operationEl.textContent = message ? `${phase} — ${message}` : phase;
  operationEl.className =
    "status " +
    (phase === "done"
      ? "ok"
      : phase === "error"
        ? "err"
        : "idle");
  const busy = phase === "pulling" || phase === "writing" || phase === "applying";
  pullBtn.disabled = busy;
  pushBtn.disabled = busy;
}

saveBtn.addEventListener("click", async () => {
  const host = hostInput.value.trim() || "127.0.0.1";
  const port = Number(portInput.value.trim() || "7878");
  const token = tokenInput.value.trim();
  const watchStudio = watchInput.checked;
  await setSettings({ host, port, token, watchStudio });
  await chrome.runtime.sendMessage({ kind: "pavibe:reconnect" });
  await chrome.runtime.sendMessage({
    kind: "pavibe:watch_studio_setting",
    enabled: watchStudio,
  });
});

watchInput.addEventListener("change", async () => {
  const enabled = watchInput.checked;
  await setSettings({ watchStudio: enabled });
  await chrome.runtime.sendMessage({
    kind: "pavibe:watch_studio_setting",
    enabled,
  });
});

pullBtn.addEventListener("click", async () => {
  const operationId = crypto.randomUUID();
  setOperationUi("pulling", "Starting Studio pull");
  try {
    let clipboardYaml: string | undefined;
    try {
      const text = await navigator.clipboard.readText();
      if (/^\s*Screens\s*:/m.test(text)) {
        clipboardYaml = text;
      }
    } catch {
      // Fall back to asking the Studio content script to capture.
    }
    const reply = (await chrome.runtime.sendMessage({
      kind: "pavibe:pull_from_studio",
      operationId,
      yaml: clipboardYaml,
      source: clipboardYaml ? "popup-clipboard" : undefined,
    })) as { ok: boolean; reason?: string; screenCount?: number } | undefined;
    if (reply?.ok) {
      setOperationUi("writing", `Captured ${reply.screenCount ?? "?"} screen(s)`);
    } else {
      setOperationUi("error", reply?.reason ?? "pull failed");
    }
  } catch (err) {
    setOperationUi("error", (err as Error).message);
  }
});

pushBtn.addEventListener("click", async () => {
  const operationId = crypto.randomUUID();
  setOperationUi("writing", "Requesting local push");
  try {
    const reply = (await chrome.runtime.sendMessage({
      kind: "pavibe:push_to_studio",
      operationId,
    })) as { ok: boolean; reason?: string } | undefined;
    if (!reply?.ok) {
      setOperationUi("error", reply?.reason ?? "push failed");
    }
  } catch (err) {
    setOperationUi("error", (err as Error).message);
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (
    message &&
    typeof message === "object" &&
    (message as { kind?: string }).kind === "pavibe:status"
  ) {
    const m = message as { status: string; error: string | null };
    setStatusUi(m.status, m.error);
  } else if (
    message &&
    typeof message === "object" &&
    (message as { kind?: string }).kind === "pavibe:operation"
  ) {
    const m = message as { phase: OperationPhase; message: string | null };
    setOperationUi(m.phase, m.message);
  }
  return false;
});

void chrome.runtime
  .sendMessage({ kind: "pavibe:status:get" })
  .then((resp) => {
    if (resp && typeof resp === "object") {
      const m = resp as { status: string; error: string | null };
      setStatusUi(m.status, m.error);
      const op = (resp as {
        operation?: { phase: OperationPhase; message: string | null };
      }).operation;
      if (op) setOperationUi(op.phase, op.message);
    }
  })
  .catch(() => {
    setStatusUi("disconnected", null);
  });

async function refreshTrustedStatus(): Promise<void> {
  try {
    const reply = (await chrome.runtime.sendMessage({
      kind: "pavibe:has_debugger_permission",
    })) as { ok: boolean } | undefined;
    if (reply?.ok) {
      trustedStatusEl.textContent = "Trusted input: ✓ enabled";
      trustedStatusEl.style.color = "#1a8a3a";
    } else {
      // With debugger now in required `permissions`, this only happens if
      // Edge has stripped it (rare) or the bundle is stale.
      trustedStatusEl.textContent =
        "Trusted input: missing — reinstall the extension (Remove + Load unpacked)";
      trustedStatusEl.style.color = "#b91c1c";
    }
  } catch {
    trustedStatusEl.textContent = "Trusted input: unknown";
  }
}

void refreshTrustedStatus();
void load();
