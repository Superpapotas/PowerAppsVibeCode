#!/usr/bin/env node
import { mkdir, readFile, writeFile, access, readdir } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { defineCommand, runMain } from "citty";
import { log } from "./log.js";
import { makeMessageId, startServer } from "./server.js";
import { startWatcher } from "./watcher.js";
import { pacAvailable, unpackMsapp } from "./pac.js";
import { PROTOCOL_VERSION } from "./protocol.js";
import {
  parseScreenYaml,
  serializeScreen,
  type Screen,
} from "./yaml.js";
import { validateAgainstSchema } from "./schema.js";
import { validateScreen as validateScreenFx } from "./fx.js";
import { validateAppReferences } from "./refs.js";

const DAEMON_VERSION = "0.1.0";
const DEFAULT_PORT = 7878;
const DEFAULT_HOST = "127.0.0.1";

async function loadOrCreateToken(): Promise<string> {
  const tokenPath = join(homedir(), ".pavibe", "token");
  try {
    return (await readFile(tokenPath, "utf8")).trim();
  } catch {
    const token = randomUUID();
    await mkdir(dirname(tokenPath), { recursive: true });
    await writeFile(tokenPath, token + "\n", { mode: 0o600 });
    log.info({ tokenPath }, "generated new daemon token");
    return token;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const initCmd = defineCommand({
  meta: { name: "init", description: "Create a PAVibeCode workspace." },
  args: {
    folder: { type: "positional", description: "Workspace folder", required: true },
  },
  async run({ args }) {
    const target = resolve(args.folder);
    await mkdir(join(target, "Src"), { recursive: true });
    await mkdir(join(target, "Components"), { recursive: true });
    const configPath = join(target, "pavibe.config.json");
    if (!(await exists(configPath))) {
      await writeFile(
        configPath,
        JSON.stringify(
          {
            version: 1,
            port: DEFAULT_PORT,
            host: DEFAULT_HOST,
            // Screens whose name appears here are treated as "Studio-owned"
            // and never pushed/pulled. The default Screen1 stays in Studio
            // so any other screen can always be deleted (Studio refuses to
            // delete the *only* screen in an app).
            safetyScreens: ["Screen1"],
          },
          null,
          2,
        ) + "\n",
      );
    }
    await loadOrCreateToken();
    log.info({ workspace: target }, "workspace initialized");
    process.stdout.write(
      `\n✓ Workspace ready at ${target}\n` +
        `  Next: pavibe pull <YourApp.msapp>\n` +
        `        pavibe sync\n\n` +
        `  Note: Studio's default 'Screen1' is preserved automatically — pavibe\n` +
        `        does not push or pull it. Keep it in your Studio app so any\n` +
        `        other screen can always be safely replaced.\n\n`,
    );
  },
});

const pullCmd = defineCommand({
  meta: {
    name: "pull",
    description: "Bootstrap workspace from a .msapp file (requires `pac`).",
  },
  args: {
    msapp: { type: "positional", description: ".msapp file path", required: true },
    workspace: {
      type: "string",
      description: "Workspace folder (default: cwd)",
    },
  },
  async run({ args }) {
    const workspace = resolve(args.workspace ?? ".");
    const msapp = resolve(args.msapp);
    if (!(await pacAvailable())) {
      log.error(
        "pac CLI not found. Install: https://learn.microsoft.com/en-us/power-platform/developer/cli/introduction",
      );
      process.exit(1);
    }
    log.info({ msapp, workspace }, "unpacking msapp");
    await unpackMsapp(msapp, workspace);
    log.info("unpack complete");
  },
});

const syncCmd = defineCommand({
  meta: {
    name: "sync",
    description: "Start the daemon: file watcher + WebSocket bridge.",
  },
  args: {
    workspace: {
      type: "string",
      description: "Workspace folder (default: cwd)",
    },
    port: { type: "string", description: `Port (default ${DEFAULT_PORT})` },
    host: { type: "string", description: `Host (default ${DEFAULT_HOST})` },
  },
  async run({ args }) {
    const workspace = resolve(args.workspace ?? ".");
    const port = args.port ? Number(args.port) : DEFAULT_PORT;
    const host = args.host ?? DEFAULT_HOST;
    const token = await loadOrCreateToken();

    const watcherRef: { current: ReturnType<typeof startWatcher> | null } = {
      current: null,
    };
    const server = await startServer({
      port,
      host,
      token,
      workspace,
      daemonVersion: DAEMON_VERSION,
      onClientMessage: async (msg) => {
        if (!watcherRef.current) return;
        if (msg.op === "studio_change") {
          const result = await watcherRef.current.applyStudioChange(
            msg.screen,
            msg.path,
            msg.yaml,
          );
          if (!result.ok) {
            log.warn(
              { reason: result.reason, screen: msg.screen, path: msg.path },
              "reverse sync failed",
            );
          }
        } else if (msg.op === "studio_pull") {
          server.broadcast({
            v: PROTOCOL_VERSION,
            op: "operation_status",
            operationId: msg.operationId,
            phase: "writing",
            message: "Writing Studio YAML to local screen files",
          });
          const result = await watcherRef.current.applyStudioPull(msg.yaml);
          log.info(
            { written: result.written, skipped: result.skipped },
            "applied studio_pull",
          );
          server.broadcast({
            v: PROTOCOL_VERSION,
            op: "operation_status",
            operationId: msg.operationId,
            phase: result.ok ? "done" : "error",
            message: result.ok
              ? `Pulled ${result.written.length} screen(s)`
              : result.skipped[0]?.reason ?? "studio_pull failed",
            screenCount: result.written.length,
          });
        } else if (msg.op === "local_push_request") {
          server.broadcast({
            v: PROTOCOL_VERSION,
            op: "operation_status",
            operationId: msg.operationId,
            phase: "writing",
            message: "Packing local screen files",
          });
          const result = await watcherRef.current.buildLocalAppPush();
          if (!result.ok || !result.screens || result.screens.length === 0) {
            server.broadcast({
              v: PROTOCOL_VERSION,
              op: "operation_status",
              operationId: msg.operationId,
              phase: "error",
              message: result.reason ?? "failed to pack local app",
            });
            return;
          }
          // Phase 1: wipe Studio's non-safety screens so every paste below
          // lands in a clean tree (no name collisions on the screen or its
          // child controls). Studio always has at least Screen1 left, so
          // every delete is legal.
          server.broadcast({
            v: PROTOCOL_VERSION,
            op: "clean_screens",
            id: makeMessageId(),
            operationId: msg.operationId,
            keepScreens: ["Screen1"],
          });
          // Phase 2: paste each local screen.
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
            message: `Replacing ${result.screens.length} screen(s) in Studio`,
            screenCount: result.screens.length,
          });
          const expectedMs = Math.min(
            60_000,
            result.screens.length * 1500 + 1000,
          );
          setTimeout(() => {
            server.broadcast({
              v: PROTOCOL_VERSION,
              op: "operation_status",
              operationId: msg.operationId,
              phase: "done",
              message: `Pushed ${result.screens!.length} screen(s)`,
              screenCount: result.screens!.length,
            });
          }, expectedMs);
        }
      },
    });
    const watcher = startWatcher({
      workspace,
      emit: (msg) => server.broadcast(msg),
    });
    watcherRef.current = watcher;

    process.stdout.write(
      `\n✓ pavibe is running\n` +
        `  workspace : ${workspace}\n` +
        `  websocket : ws://${host}:${server.port}/?token=<token>\n` +
        `  token file: ${join(homedir(), ".pavibe", "token")}\n\n` +
        `  Open Power Apps Studio in Chrome/Edge with the PAVibe extension installed,\n` +
        `  paste your token in the popup, then edit your YAMLs.\n\n` +
        `  (Token shown above is the one to paste into the extension.)\n` +
        `  TOKEN: ${token}\n\n`,
    );

    const shutdown = async () => {
      log.info("shutting down");
      await watcher.close();
      await server.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  },
});

const statusCmd = defineCommand({
  meta: { name: "status", description: "Show daemon configuration." },
  async run() {
    const tokenPath = join(homedir(), ".pavibe", "token");
    process.stdout.write(`token file: ${tokenPath}\n`);
    process.stdout.write(`pac available: ${await pacAvailable()}\n`);
  },
});

const compileCmd = defineCommand({
  meta: {
    name: "compile",
    description:
      "Validate every Src/*.pa.yaml against the pa-yaml schema, Power Fx syntax, and cross-references (unknown control names, wrong props on modern controls).",
  },
  args: {
    workspace: {
      type: "positional",
      description: "Workspace folder (default: cwd)",
      required: false,
      default: ".",
    },
    srcDir: {
      type: "string",
      description: "Subdirectory holding screen files (default: Src)",
    },
  },
  async run({ args }) {
    const ws = resolve(args.workspace ?? ".");
    const srcDir = join(ws, args.srcDir ?? "Src");
    let names: string[];
    try {
      names = await readdir(srcDir);
    } catch (err) {
      process.stderr.write(
        `\n✗ could not read ${srcDir}: ${(err as Error).message}\n`,
      );
      process.exit(1);
    }
    const files = names.filter((n) => n.endsWith(".pa.yaml")).sort();
    if (files.length === 0) {
      process.stderr.write(`\n✗ no .pa.yaml files found in ${srcDir}\n`);
      process.exit(1);
    }

    const screens: Screen[] = [];
    let errorCount = 0;
    const lines: string[] = [];

    const reportError = (file: string, where: string, message: string): void => {
      errorCount++;
      lines.push(`  ✗ ${file} · ${where} · ${message}`);
    };

    for (const file of files) {
      const rel = join(args.srcDir ?? "Src", file);
      const fullPath = join(ws, rel);
      let text: string;
      try {
        text = await readFile(fullPath, "utf8");
      } catch (err) {
        reportError(rel, "read", (err as Error).message);
        continue;
      }
      let raw: unknown;
      try {
        raw = parseYaml(text);
      } catch (err) {
        reportError(rel, "yaml-parse", (err as Error).message);
        continue;
      }
      const schema = validateAgainstSchema(raw);
      for (const i of schema.issues) {
        reportError(rel, `schema ${i.path || "/"}`, i.message);
      }
      let screen: Screen;
      try {
        screen = parseScreenYaml(text);
      } catch (err) {
        reportError(rel, "structural-parse", (err as Error).message);
        continue;
      }
      screens.push(screen);
      const fxResult = validateScreenFx(screen);
      for (const i of fxResult.issues) {
        reportError(
          rel,
          `fx ${i.controlPath.join(".") || "<screen>"}.${i.property}`,
          i.message,
        );
      }
    }

    if (screens.length > 0) {
      const refResult = validateAppReferences({
        screens,
        components: [],
        componentDefinitions: [],
      });
      for (const i of refResult.issues) {
        reportError(
          `${i.screen}.pa.yaml`,
          `ref ${i.controlPath.join(".") || "<screen>"}.${i.property}`,
          i.message,
        );
      }
    }

    if (errorCount > 0) {
      process.stderr.write(`\n✗ compile failed — ${errorCount} issue(s):\n`);
      for (const line of lines) process.stderr.write(line + "\n");
      process.stderr.write("\n");
      process.exit(1);
    }
    process.stdout.write(
      `\n✓ compile clean — ${screens.length} screen(s) in ${srcDir}\n` +
        `  schema: ok · fx: ok · references: ok\n\n`,
    );
  },
});

const main = defineCommand({
  meta: {
    name: "pavibe",
    version: DAEMON_VERSION,
    description: "Live sync between local Power Fx YAML and Power Apps Studio.",
  },
  subCommands: {
    init: initCmd,
    pull: pullCmd,
    sync: syncCmd,
    status: statusCmd,
    compile: compileCmd,
  },
});

void runMain(main);
