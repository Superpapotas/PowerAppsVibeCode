import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import { parse as parseYaml } from "yaml";
import { log } from "./log.js";
import {
  diffScreens,
  parseAppYaml,
  parseControlFromClipboard,
  parseScreenYaml,
  replaceControlAtPath,
  serializeControlForClipboard,
  serializeAppYaml,
  serializeScreen,
  type Screen,
} from "./yaml.js";
import {
  PROTOCOL_VERSION,
  type ServerMessage,
} from "./protocol.js";
import { makeMessageId } from "./server.js";
import { validateControl, validateProperty } from "./fx.js";
import { validateAgainstSchema } from "./schema.js";
import { validateScreenReferences } from "./refs.js";

export interface WatcherOptions {
  workspace: string;
  /** Subdirectory under workspace to watch. */
  screensDir?: string;
  /** File extension (without dot) to consider screen files. */
  extension?: string;
  /** Debounce in ms. */
  debounceMs?: number;
  /**
   * Screen names that PAVibeCode treats as "Studio-owned" and never pushes
   * to Studio or pulls into the workspace. Defaults to `["Screen1"]` so a
   * blank canvas app always retains its default screen — which keeps every
   * other screen safely deletable (Studio refuses to delete the only screen
   * in an app).
   */
  safetyScreens?: string[];
  /** Called with messages to push out to clients. */
  emit: (message: ServerMessage) => void;
}

/** Default screen names PAVibeCode leaves alone in Studio. */
export const DEFAULT_SAFETY_SCREENS: readonly string[] = ["Screen1"];

export interface PavibeWatcher {
  close(): Promise<void>;
  /**
   * Apply a reverse-sync change reported by the extension. Updates the
   * in-memory snapshot first so the resulting file write does not
   * round-trip back to Studio as a forward update.
   */
  applyStudioChange(
    screenName: string,
    path: string[],
    yaml: string,
  ): Promise<{ ok: boolean; reason?: string }>;
  /**
   * One-shot pull: parse full app YAML copied from Studio's App tree row
   * and write one canonical `Src/<name>.pa.yaml` file per screen.
   */
  applyStudioPull(yaml: string): Promise<{
    ok: boolean;
    written: string[];
    skipped: { screen: string; reason: string }[];
  }>;
  /**
   * Compose current local screen files into a full app YAML payload for
   * an explicit local -> Studio push operation. `screens` is also returned
   * so callers can enumerate per-control updates instead of pasting the
   * whole app at once (which causes Studio to create `_1`-suffixed copies).
   */
  buildLocalAppPush(): Promise<{
    ok: boolean;
    yaml?: string;
    screenCount?: number;
    screens?: Screen[];
    reason?: string;
  }>;
}

export function startWatcher(options: WatcherOptions): PavibeWatcher {
  // Per https://learn.microsoft.com/en-us/power-apps/maker/canvas-apps/power-apps-yaml#source-code-payaml
  // the active Power Apps source-code format lives in `Src/*.pa.yaml`.
  // The legacy `Screens/*.fx.yaml` was the now-retired experimental format.
  const screensDir = options.screensDir ?? "Src";
  const extension = options.extension ?? ".pa.yaml";
  const debounceMs = options.debounceMs ?? 300;
  const safetyScreens = new Set(options.safetyScreens ?? DEFAULT_SAFETY_SCREENS);
  const snapshots = new Map<string, Screen>();
  const pending = new Map<string, NodeJS.Timeout>();
  const watchPath = join(options.workspace, screensDir);
  const normalizeRel = (path: string): string => path.replaceAll("\\", "/");
  const workspaceRel = (file: string): string =>
    normalizeRel(relative(options.workspace, file));
  const screenRel = (file: string): string => normalizeRel(join(screensDir, file));

  const watcher: FSWatcher = chokidar.watch(watchPath, {
    ignoreInitial: false,
    awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
  });

  const isScreenFile = (file: string): boolean => file.endsWith(extension);

  const handle = async (file: string, kind: "add" | "change") => {
    const rel = workspaceRel(file);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (err) {
      log.warn({ err, file }, "failed to read file");
      return;
    }
    // Schema-validate the raw document before doing anything else. If the
    // file is structurally invalid (unknown property, wrong type, missing
    // required field), surface those errors and skip the typed parse —
    // typed parse may throw on the same issues but with worse messages.
    let rawDoc: unknown;
    try {
      rawDoc = parseYaml(text);
    } catch (err) {
      log.warn({ err, file: rel }, "YAML syntax error; ignoring");
      return;
    }
    const schemaResult = validateAgainstSchema(rawDoc);
    if (!schemaResult.ok) {
      log.warn(
        { file: rel, count: schemaResult.issues.length, first: schemaResult.issues[0] },
        "schema validation failed; skipping",
      );
      const screenHint = basename(rel, extension);
      options.emit({
        v: PROTOCOL_VERSION,
        op: "validation_error",
        id: makeMessageId(),
        screen: screenHint,
        path: [],
        issues: schemaResult.issues.map((i) => ({
          property: i.path === "/" ? "<root>" : i.path,
          message: `[schema] ${i.message}`,
          excerpt: i.unexpectedProperty ?? "",
        })),
      });
      return;
    }

    let screen: Screen;
    try {
      screen = parseScreenYaml(text);
    } catch (err) {
      log.warn({ err, file: rel }, "failed to parse; ignoring");
      return;
    }
    const previous = snapshots.get(rel);
    // Always update the snapshot before validation so reverse-sync ops
    // (applyStudioChange) can still locate the screen even if the new
    // content fails reference checks.
    snapshots.set(rel, screen);
    if (kind === "add" && !previous) {
      log.info({ file: rel, screen: screen.name }, "snapshot loaded");
      return;
    }
    // Cross-reference validation: unknown control names, wrong props on
    // modern controls (TextInput.Text vs .Value, etc.). Issues here are
    // logged as warnings but do NOT block emit — the regex-based checker
    // has false positives on chained record access and apps that mix
    // versioned namespaces. Use `pavibe compile` for the hard check.
    const refResult = validateScreenReferences(screen);
    if (!refResult.ok) {
      log.warn(
        {
          file: rel,
          count: refResult.issues.length,
          first: refResult.issues[0],
        },
        "reference validation produced warnings (non-blocking; run `pavibe compile` for the hard check)",
      );
    }
    if (!previous) {
      // first change with no prior snapshot — treat as full screen update
      options.emit({
        v: PROTOCOL_VERSION,
        op: "update_screen",
        id: makeMessageId(),
        screen: screen.name,
        yaml: serializeScreen(screen),
      });
      return;
    }
    const changes = diffScreens(previous, screen);
    if (changes.length === 0) return;
    log.info(
      { file: rel, count: changes.length },
      "emitting changes",
    );
    for (const change of changes) {
      if (change.path.length === 0) {
        // screen-level property change — validate the screen's own props
        const screenIssues: { property: string; message: string; excerpt: string }[] = [];
        for (const [property, value] of Object.entries(screen.properties)) {
          for (const message of validateProperty(value)) {
            screenIssues.push({
              property,
              message,
              excerpt:
                value.length > 80 ? value.slice(0, 80) + "…" : value,
            });
          }
        }
        if (screenIssues.length > 0) {
          log.warn(
            { screen: change.screen, issues: screenIssues },
            "Power Fx validation failed; skipping update_screen",
          );
          options.emit({
            v: PROTOCOL_VERSION,
            op: "validation_error",
            id: makeMessageId(),
            screen: change.screen,
            path: [],
            issues: screenIssues,
          });
          continue;
        }
        options.emit({
          v: PROTOCOL_VERSION,
          op: "update_screen",
          id: makeMessageId(),
          screen: screen.name,
          yaml: serializeScreen(screen),
        });
        continue;
      }
      if (change.kind === "removed") {
        options.emit({
          v: PROTOCOL_VERSION,
          op: "remove_control",
          id: makeMessageId(),
          screen: change.screen,
          path: change.path,
        });
        continue;
      }
      const ctrl = change.control;
      if (!ctrl) continue;
      const controlIssues = validateControl(ctrl, change.path.slice(0, -1));
      if (controlIssues.length > 0) {
        log.warn(
          { screen: change.screen, path: change.path, issues: controlIssues },
          "Power Fx validation failed; skipping update_control",
        );
        options.emit({
          v: PROTOCOL_VERSION,
          op: "validation_error",
          id: makeMessageId(),
          screen: change.screen,
          path: change.path,
          issues: controlIssues.map((i) => ({
            property: `${i.controlPath.join(".")}.${i.property}`,
            message: i.message,
            excerpt: i.excerpt,
          })),
        });
        continue;
      }
      options.emit({
        v: PROTOCOL_VERSION,
        op: "update_control",
        id: makeMessageId(),
        screen: change.screen,
        path: change.path,
        yaml: serializeControlForClipboard(ctrl),
      });
    }
  };

  const debounce = (file: string, kind: "add" | "change") => {
    const existing = pending.get(file);
    if (existing) clearTimeout(existing);
    pending.set(
      file,
      setTimeout(() => {
        pending.delete(file);
        void handle(file, kind);
      }, debounceMs),
    );
  };

  watcher.on("add", (file) => {
    if (isScreenFile(file)) debounce(file, "add");
  });
  watcher.on("change", (file) => {
    if (isScreenFile(file)) debounce(file, "change");
  });
  watcher.on("error", (err) => log.error({ err }, "watcher error"));

  return {
    async close() {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      await watcher.close();
    },
    async applyStudioChange(screenName, path, yaml) {
      if (path.length === 0) {
        return { ok: false, reason: "screen-level reverse sync not yet supported" };
      }
      let targetFile: string | undefined;
      let currentScreen: Screen | undefined;
      for (const [file, snap] of snapshots) {
        if (snap.name === screenName) {
          targetFile = file;
          currentScreen = snap;
          break;
        }
      }
      if (!targetFile || !currentScreen) {
        return { ok: false, reason: `unknown screen: ${screenName}` };
      }
      let newControl;
      try {
        newControl = parseControlFromClipboard(yaml);
      } catch (err) {
        return {
          ok: false,
          reason: `failed to parse control YAML: ${(err as Error).message}`,
        };
      }
      const expectedName = path[path.length - 1];
      if (newControl.name !== expectedName) {
        return {
          ok: false,
          reason: `name mismatch: path expects '${expectedName}', YAML has '${newControl.name}'`,
        };
      }
      const result = replaceControlAtPath(currentScreen, path, newControl);
      if (!result.replaced) {
        return {
          ok: false,
          reason: `control not found at ${path.join(".")} in screen ${screenName}`,
        };
      }
      // Update snapshot first so the upcoming chokidar event sees no diff.
      snapshots.set(targetFile, result.screen);
      const fullPath = join(options.workspace, targetFile);
      try {
        await writeFile(fullPath, serializeScreen(result.screen), "utf8");
        log.info(
          { file: targetFile, path: path.join(".") },
          "applied reverse-sync change",
        );
      } catch (err) {
        return {
          ok: false,
          reason: `write failed: ${(err as Error).message}`,
        };
      }
      return { ok: true };
    },
    async applyStudioPull(yaml) {
      const written: string[] = [];
      const skipped: { screen: string; reason: string }[] = [];
      let screens: Screen[];
      try {
        screens = parseAppYaml(yaml).screens;
      } catch (err) {
        return {
          ok: false,
          written,
          skipped: [
            {
              screen: "App",
              reason: `app yaml parse failed: ${(err as Error).message}`,
            },
          ],
        };
      }
      if (screens.length === 0) {
        return {
          ok: false,
          written,
          skipped: [{ screen: "App", reason: "no Screens found in app YAML" }],
        };
      }
      await mkdir(join(options.workspace, screensDir), { recursive: true });
      for (const screen of screens) {
        if (safetyScreens.has(screen.name)) {
          log.info(
            { screen: screen.name },
            "skipping safety screen on pull (Studio-owned)",
          );
          skipped.push({
            screen: screen.name,
            reason: "safety screen (Studio-owned, never written to workspace)",
          });
          continue;
        }
        const file = `${screen.name}${extension}`;
        const rel = screenRel(file);
        snapshots.set(rel, screen);
        try {
          await writeFile(
            join(options.workspace, rel),
            serializeScreen(screen),
            "utf8",
          );
          written.push(rel);
          log.info(
            { file: rel, controlCount: screen.children.length },
            "wrote pulled screen",
          );
        } catch (err) {
          skipped.push({
            screen: screen.name,
            reason: `write failed: ${(err as Error).message}`,
          });
        }
      }
      return { ok: written.length > 0, written, skipped };
    },
    async buildLocalAppPush() {
      const dir = join(options.workspace, screensDir);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (err) {
        return {
          ok: false,
          reason: `failed to read ${screensDir}: ${(err as Error).message}`,
        };
      }
      const screens: Screen[] = [];
      for (const name of names.filter((n) => n.endsWith(extension)).sort()) {
        const rel = screenRel(name);
        let text: string;
        try {
          text = await readFile(join(options.workspace, rel), "utf8");
        } catch (err) {
          return { ok: false, reason: `failed to read ${rel}: ${(err as Error).message}` };
        }
        let rawDoc: unknown;
        try {
          rawDoc = parseYaml(text);
        } catch (err) {
          return { ok: false, reason: `YAML syntax error in ${rel}: ${(err as Error).message}` };
        }
        const schemaResult = validateAgainstSchema(rawDoc);
        if (!schemaResult.ok) {
          return {
            ok: false,
            reason: `schema validation failed in ${rel}: ${schemaResult.issues[0]?.message ?? "unknown error"}`,
          };
        }
        let parsed: Screen;
        try {
          parsed = parseScreenYaml(text);
        } catch (err) {
          return { ok: false, reason: `failed to parse ${rel}: ${(err as Error).message}` };
        }
        if (safetyScreens.has(parsed.name)) {
          log.info(
            { screen: parsed.name, file: rel },
            "skipping safety screen on push (Studio-owned)",
          );
          continue;
        }
        screens.push(parsed);
      }
      if (screens.length === 0) {
        return {
          ok: false,
          reason: `no pushable ${extension} files in ${screensDir} (safety screens are skipped)`,
        };
      }
      return {
        ok: true,
        yaml: serializeAppYaml({ screens }),
        screenCount: screens.length,
        screens,
      };
    },
  };
}
