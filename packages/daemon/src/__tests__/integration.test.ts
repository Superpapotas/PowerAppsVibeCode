import { mkdtemp, mkdir, writeFile, rm, copyFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { makeMessageId, startServer, type PavibeServer } from "../server.js";
import { startWatcher, type PavibeWatcher } from "../watcher.js";
import { PROTOCOL_VERSION, type ServerMessage, type ClientMessage } from "../protocol.js";
import { serializeScreen } from "../yaml.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(here, "../../../../fixtures/powerapps_v2.pa");

async function pickPort(): Promise<number> {
  const net = await import("node:net");
  return new Promise<number>((resolveP, rejectP) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (typeof addr === "object" && addr) {
        const p = addr.port;
        srv.close(() => resolveP(p));
      } else {
        rejectP(new Error("no address"));
      }
    });
  });
}

async function waitFor<T>(
  fn: () => T | undefined,
  timeoutMs = 4000,
): Promise<T> {
  const start = Date.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("daemon integration", () => {
  let workspace: string;
  let server: PavibeServer;
  let watcher: PavibeWatcher;
  let port: number;
  const token = "test-token-123";

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "pavibe-it-"));
    await mkdir(join(workspace, "Src"), { recursive: true });
    port = await pickPort();
    const watcherRef: { current: PavibeWatcher | null } = { current: null };
    server = await startServer({
      port,
      host: "127.0.0.1",
      token,
      workspace,
      daemonVersion: "0.0.0-test",
      allowedOrigins: null,
      onClientMessage: async (msg) => {
        if (!watcherRef.current) return;
        if (msg.op === "studio_change") {
          await watcherRef.current.applyStudioChange(
            msg.screen,
            msg.path,
            msg.yaml,
          );
        } else if (msg.op === "studio_pull") {
          await watcherRef.current.applyStudioPull(msg.yaml);
        } else if (msg.op === "local_push_request") {
          const result = await watcherRef.current.buildLocalAppPush();
          if (!result.ok || !result.screens) return;
          server.broadcast({
            v: PROTOCOL_VERSION,
            op: "clean_screens",
            id: makeMessageId(),
            operationId: msg.operationId,
            keepScreens: ["Screen1"],
          });
          for (const screen of result.screens) {
            server.broadcast({
              v: PROTOCOL_VERSION,
              op: "update_screen",
              id: makeMessageId(),
              screen: screen.name,
              yaml: serializeScreen(screen),
            });
          }
          server.broadcast({
            v: PROTOCOL_VERSION,
            op: "operation_status",
            operationId: msg.operationId,
            phase: "applying",
            message: `Replacing ${result.screens.length} screen(s)`,
            screenCount: result.screens.length,
          });
        }
      },
    });
    watcher = startWatcher({
      workspace,
      debounceMs: 50,
      emit: (msg) => server.broadcast(msg),
    });
    watcherRef.current = watcher;
  });

  afterEach(async () => {
    await watcher.close();
    await server.close();
    await rm(workspace, { recursive: true, force: true });
  });

  it("authenticates with token and sends hello", async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    const received: ServerMessage[] = [];
    ws.on("message", (data) => {
      received.push(JSON.parse(data.toString()) as ServerMessage);
    });
    await new Promise((resolveOpen, rejectOpen) => {
      ws.on("open", () => resolveOpen(undefined));
      ws.on("error", rejectOpen);
    });
    const hello = await waitFor(() =>
      received.find((m) => m.op === "hello"),
    );
    expect(hello.op).toBe("hello");
    expect(hello.v).toBe(PROTOCOL_VERSION);
    ws.close();
  });

  it("rejects connections with wrong token", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=wrong`);
    await new Promise((resolveErr) => {
      ws.on("error", () => resolveErr(undefined));
      ws.on("close", () => resolveErr(undefined));
    });
    expect(ws.readyState).not.toBe(WebSocket.OPEN);
  });

  it("blocks emit on schema violation (unknown top-level property)", async () => {
    const screenFile = join(workspace, "Src", "scrForecast.pa.yaml");
    await copyFile(fixturePath, screenFile);

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    const received: ServerMessage[] = [];
    ws.on("message", (data) => {
      received.push(JSON.parse(data.toString()) as ServerMessage);
    });
    await new Promise((r) => ws.on("open", () => r(undefined)));
    await new Promise((r) => setTimeout(r, 250));

    const fs = await import("node:fs/promises");
    const text = await fs.readFile(screenFile, "utf8");
    // prepend an unknown top-level property
    const broken = `BogusKey: hi\n` + text;
    await fs.writeFile(screenFile, broken);

    const err = await waitFor(
      () => received.find((m) => m.op === "validation_error"),
      6000,
    );
    expect(err.op).toBe("validation_error");
    if (err.op !== "validation_error") throw new Error("guard");
    expect(err.issues.some((i) => i.message.includes("[schema]"))).toBe(true);

    const update = received.find((m) => m.op === "update_control");
    expect(update).toBeUndefined();

    ws.close();
  });

  it("blocks emit and reports validation_error for invalid Power Fx", async () => {
    const screenFile = join(workspace, "Src", "scrForecast.pa.yaml");
    await copyFile(fixturePath, screenFile);

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    const received: ServerMessage[] = [];
    ws.on("message", (data) => {
      received.push(JSON.parse(data.toString()) as ServerMessage);
    });
    await new Promise((r) => ws.on("open", () => r(undefined)));
    await new Promise((r) => setTimeout(r, 250));

    // Introduce an unbalanced paren in lblTitle
    const fs = await import("node:fs/promises");
    const text = await fs.readFile(screenFile, "utf8");
    const broken = text.replace(
      'Text: ="Weekly Revenue Forecast"',
      'Text: =Concatenate("Bad"',
    );
    await fs.writeFile(screenFile, broken);

    const err = await waitFor(
      () => received.find((m) => m.op === "validation_error"),
      6000,
    );
    expect(err.op).toBe("validation_error");
    if (err.op !== "validation_error") throw new Error("guard");
    expect(err.path).toEqual(["lblTitle"]);
    expect(err.issues.length).toBeGreaterThan(0);

    // No update_control should have been emitted for this change
    const update = received.find((m) => m.op === "update_control");
    expect(update).toBeUndefined();

    ws.close();
  });

  it("studio_pull splits full App YAML into per-screen files", async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    const received: ServerMessage[] = [];
    ws.on("message", (data) => {
      received.push(JSON.parse(data.toString()) as ServerMessage);
    });
    await new Promise((r) => ws.on("open", () => r(undefined)));

    const appYaml = [
      "Screens:",
      "  scrPulled:",
      "    Properties:",
      '      Fill: =RGBA(1, 2, 3, 1)',
      "    Children:",
      "      - lblA:",
      "          Control: Label",
      "          Properties:",
      '            Text: ="from pull"',
      "  scrSecond:",
      "    Properties:",
      '      Fill: =RGBA(4, 5, 6, 1)',
      "    Children:",
      "      - lblB:",
      "          Control: Label",
      "          Properties:",
      '            Text: ="second screen"',
      "ComponentDefinitions:",
      "  - cmpUnused:",
      "      Control: Component",
      "      Properties:",
      '        Fill: =RGBA(0, 0, 0, 0)',
      "",
    ].join("\n");

    const msg: ClientMessage = {
      v: PROTOCOL_VERSION,
      op: "studio_pull",
      operationId: "test-pull-1",
      yaml: appYaml,
      source: "App",
    };
    ws.send(JSON.stringify(msg));

    await new Promise((r) => setTimeout(r, 600));

    const fs = await import("node:fs/promises");
    const out = await fs.readFile(
      join(workspace, "Src", "scrPulled.pa.yaml"),
      "utf8",
    );
    expect(out).toContain("scrPulled");
    expect(out).toContain("lblA");
    expect(out).toContain('Text: ="from pull"');
    const second = await fs.readFile(
      join(workspace, "Src", "scrSecond.pa.yaml"),
      "utf8",
    );
    expect(second).toContain("scrSecond");
    expect(second).toContain("lblB");
    expect(second).toContain('Text: ="second screen"');

    // No echo
    expect(received.find((m) => m.op === "update_control")).toBeUndefined();

    ws.close();
  });

  it("studio_pull overwrites an existing screen without echoing changes", async () => {
    const existing = [
      "Screens:",
      "  scrPulled:",
      "    Properties:",
      '      Fill: =RGBA(255, 255, 255, 1)',
      "    Children:",
      "      - lblOld:",
      "          Control: Label",
      "          Properties:",
      '            Text: ="old"',
      "",
    ].join("\n");
    await writeFile(join(workspace, "Src", "scrPulled.pa.yaml"), existing);
    await new Promise((r) => setTimeout(r, 250));

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    const received: ServerMessage[] = [];
    ws.on("message", (data) => {
      received.push(JSON.parse(data.toString()) as ServerMessage);
    });
    await new Promise((r) => ws.on("open", () => r(undefined)));

    const pulledYaml = [
      "Screens:",
      "  scrPulled:",
      "    Properties:",
      '      Fill: =RGBA(1, 2, 3, 1)',
      "    Children:",
      "      - lblNew:",
      "          Control: Label",
      "          Properties:",
      '            Text: ="new from pull"',
      "",
    ].join("\n");

    const msg: ClientMessage = {
      v: PROTOCOL_VERSION,
      op: "studio_pull",
      operationId: "test-pull-2",
      yaml: pulledYaml,
      source: "App",
    };
    ws.send(JSON.stringify(msg));

    await new Promise((r) => setTimeout(r, 600));

    const out = await readFile(
      join(workspace, "Src", "scrPulled.pa.yaml"),
      "utf8",
    );
    expect(out).toContain("lblNew");
    expect(out).toContain('Text: ="new from pull"');
    expect(received.find((m) => m.op === "update_control")).toBeUndefined();
    expect(received.find((m) => m.op === "update_screen")).toBeUndefined();

    ws.close();
  });

  // The legacy `local_push_request → push_app (full app YAML)` flow was
  // replaced by per-screen `update_screen` broadcasts (see the dedicated test
  // below) because Studio's full-app paste creates `_1`-suffixed duplicates.
  // The screen-granularity flow with paste-first cleanup is the canonical
  // path for v0.2+.

  it("applies reverse sync from studio_change without echoing back", async () => {
    const screenFile = join(workspace, "Src", "scrForecast.pa.yaml");
    await copyFile(fixturePath, screenFile);

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    const received: ServerMessage[] = [];
    ws.on("message", (data) => {
      received.push(JSON.parse(data.toString()) as ServerMessage);
    });
    await new Promise((r) => ws.on("open", () => r(undefined)));
    await new Promise((r) => setTimeout(r, 250));

    // Send a studio_change for lblTitle changing its Text
    const studioYaml = [
      "- lblTitle:",
      "    Control: Label",
      "    Properties:",
      '      X: =24',
      '      Y: =14',
      '      Width: =Parent.Width - 48',
      '      Height: =36',
      '      Text: ="From Studio"',
      '      Size: =20',
      '      FontWeight: =FontWeight.Semibold',
      '      Color: =RGBA(255, 255, 255, 1)',
      "",
    ].join("\n");
    const msg: ClientMessage = {
      v: PROTOCOL_VERSION,
      op: "studio_change",
      screen: "scrForecast",
      path: ["lblTitle"],
      yaml: studioYaml,
    };
    ws.send(JSON.stringify(msg));

    // Wait long enough for daemon to apply + chokidar to fire
    await new Promise((r) => setTimeout(r, 800));

    const fileText = await readFile(screenFile, "utf8");
    expect(fileText).toContain('Text: ="From Studio"');

    // Should NOT have emitted update_control for our own write
    const update = received.find((m) => m.op === "update_control");
    expect(update).toBeUndefined();

    ws.close();
  });

  it("emits update_control when a control's property changes", async () => {
    const screenFile = join(workspace, "Src", "scrForecast.pa.yaml");
    await copyFile(fixturePath, screenFile);

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    const received: ServerMessage[] = [];
    ws.on("message", (data) => {
      received.push(JSON.parse(data.toString()) as ServerMessage);
    });
    await new Promise((r) => ws.on("open", () => r(undefined)));

    // wait for initial snapshot to load (no broadcast on first add)
    await new Promise((r) => setTimeout(r, 250));

    // mutate one label's Text
    const fs = await import("node:fs/promises");
    const text = await fs.readFile(screenFile, "utf8");
    const updated = text.replace(
      'Text: ="Weekly Revenue Forecast"',
      'Text: ="Forecast Semanal"',
    );
    expect(updated).not.toBe(text);
    await fs.writeFile(screenFile, updated);

    const change = await waitFor(
      () => received.find((m) => m.op === "update_control"),
      6000,
    );
    expect(change.op).toBe("update_control");
    if (change.op !== "update_control") throw new Error("type guard");
    expect(change.path).toEqual(["lblTitle"]);
    expect(change.yaml).toContain("Forecast Semanal");

    ws.close();
  });

  it("local_push_request emits one update_screen per screen (not per-control, not push_app)", async () => {
    const screenFile = join(workspace, "Src", "scrForecast.pa.yaml");
    await copyFile(fixturePath, screenFile);

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    const received: ServerMessage[] = [];
    ws.on("message", (data) => {
      received.push(JSON.parse(data.toString()) as ServerMessage);
    });
    await new Promise((r) => ws.on("open", () => r(undefined)));
    await new Promise((r) => setTimeout(r, 250));

    const operationId = "test-op-push";
    const msg: ClientMessage = {
      v: PROTOCOL_VERSION,
      op: "local_push_request",
      operationId,
    };
    ws.send(JSON.stringify(msg));

    const applying = await waitFor(
      () =>
        received.find(
          (m) =>
            m.op === "operation_status" &&
            m.operationId === operationId &&
            m.phase === "applying",
        ),
      6000,
    );
    expect(applying.op).toBe("operation_status");

    // 1. No push_app (full-app paste causes _1 duplicates)
    expect(received.find((m) => m.op === "push_app")).toBeUndefined();
    // 2. No per-control updates (slow)
    expect(received.find((m) => m.op === "update_control")).toBeUndefined();
    // 3. Exactly one update_screen per local screen file
    const screenUpdates = received.filter((m) => m.op === "update_screen");
    expect(screenUpdates).toHaveLength(1);
    if (screenUpdates[0]?.op === "update_screen") {
      expect(screenUpdates[0].screen).toBe("scrForecast");
      expect(screenUpdates[0].yaml).toContain("Screens:");
      expect(screenUpdates[0].yaml).toContain("scrForecast:");
      expect(screenUpdates[0].yaml).toContain("lblTitle");
    }

    // clean_screens must be emitted BEFORE the first update_screen so the
    // tree is in a clean state when each paste lands.
    const cleanIdx = received.findIndex((m) => m.op === "clean_screens");
    const firstUpdateIdx = received.findIndex(
      (m) => m.op === "update_screen",
    );
    expect(cleanIdx).toBeGreaterThanOrEqual(0);
    expect(cleanIdx).toBeLessThan(firstUpdateIdx);
    const cleanMsg = received[cleanIdx];
    if (cleanMsg?.op === "clean_screens") {
      expect(cleanMsg.keepScreens).toEqual(["Screen1"]);
    }

    ws.close();
  });

  it("studio_pull skips the safety screen 'Screen1'", async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    await new Promise((r) => ws.on("open", () => r(undefined)));

    const yaml = [
      "Screens:",
      "  Screen1:",
      "    Properties:",
      '      Fill: =RGBA(1, 1, 1, 1)',
      "  scrApp:",
      "    Properties:",
      '      Fill: =RGBA(2, 2, 2, 1)',
      "    Children:",
      "      - lblHello:",
      "          Control: Label",
      "          Properties:",
      '            Text: ="hi"',
      "",
    ].join("\n");
    ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        op: "studio_pull",
        operationId: "safety-pull",
        yaml,
      } satisfies ClientMessage),
    );
    await new Promise((r) => setTimeout(r, 600));

    const fs = await import("node:fs/promises");
    await expect(
      fs.access(join(workspace, "Src", "scrApp.pa.yaml")),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(join(workspace, "Src", "Screen1.pa.yaml")),
    ).rejects.toThrow();

    ws.close();
  });

  it("local_push_request skips a local Screen1.pa.yaml (safety screen)", async () => {
    await writeFile(
      join(workspace, "Src", "Screen1.pa.yaml"),
      [
        "Screens:",
        "  Screen1:",
        "    Properties:",
        '      Fill: =RGBA(0, 0, 0, 1)',
        "",
      ].join("\n"),
    );
    await writeFile(
      join(workspace, "Src", "scrReal.pa.yaml"),
      [
        "Screens:",
        "  scrReal:",
        "    Properties:",
        '      Fill: =RGBA(9, 9, 9, 1)',
        "    Children:",
        "      - lblReal:",
        "          Control: Label",
        "          Properties:",
        '            Text: ="real"',
        "",
      ].join("\n"),
    );
    await new Promise((r) => setTimeout(r, 250));

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    const received: ServerMessage[] = [];
    ws.on("message", (data) => {
      received.push(JSON.parse(data.toString()) as ServerMessage);
    });
    await new Promise((r) => ws.on("open", () => r(undefined)));

    ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        op: "local_push_request",
        operationId: "safety-push",
      } satisfies ClientMessage),
    );
    await waitFor(
      () => received.find((m) => m.op === "operation_status" && m.phase === "applying"),
      6000,
    );
    const updates = received.filter((m) => m.op === "update_screen");
    expect(updates.length).toBe(1);
    if (updates[0]?.op === "update_screen") {
      expect(updates[0].screen).toBe("scrReal");
    }
    expect(
      received.find(
        (m) => m.op === "update_screen" && m.screen === "Screen1",
      ),
    ).toBeUndefined();
    ws.close();
  });
});
