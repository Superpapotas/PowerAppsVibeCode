# Changelog

All notable changes to PAVibeCode will be documented here. The format is loosely based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Safety screens convention** (`safetyScreens` in `pavibe.config.json`, default `["Screen1"]`). Studio refuses to delete the only screen in an app, so PAVibeCode now treats those names as Studio-owned: pulls never write them to the workspace and pushes never touch them. The convention is to keep Studio's default `Screen1` around so every other screen remains safely replaceable. Override per-workspace if you use a different placeholder name.
- **Kebab `...` menu automation for delete/rename**. Studio's tree ignores the Delete keystroke on screen rows, so the extension now drives the row's `...` button → Delete / Rename menu items (the same path you'd use manually).

### Changed (breaking)

- **Workspace layout migrated to the official Source Code format** (`Src/<name>.pa.yaml`) per [Microsoft's pa-yaml docs](https://learn.microsoft.com/en-us/power-apps/maker/canvas-apps/power-apps-yaml#source-code-payaml). The previous `Screens/<name>.fx.yaml` paths were from the experimental format, which Microsoft has now retired. Existing workspaces need a one-time migration:

  ```bash
  mv Screens Src
  for f in Src/*.fx.yaml; do mv "$f" "${f%.fx.yaml}.pa.yaml"; done
  ```

## [0.1.0] — first publish

Initial public preview. PAVibeCode lets you edit Power Apps canvas YAML locally with any AI coding CLI (Claude Code, Codex, OpenCode, KiloCode, plain editors) and round-trips changes through Power Apps Studio via a Chromium extension.

### Added

- **Daemon** (`@pavibe/daemon`):
  - File watcher that emits per-control updates over WebSocket when a `Screens/*.fx.yaml` file changes locally.
  - Pragmatic Power Fx syntax validator (`fx.ts`) that catches unbalanced delimiters, missing `=` prefix, unterminated strings, and common typos before they reach Studio.
  - JSON Schema validation against the official [Microsoft pa-yaml v3.0 schema](https://github.com/microsoft/PowerApps-Tooling/blob/master/schemas/pa-yaml/v3.0/pa.schema.yaml) (bundled).
  - CLI: `pavibe init`, `pavibe pull` (calls `pac canvas unpack`), `pavibe sync`, `pavibe status`.
  - WebSocket protocol with `update_control`, `update_screen`, `studio_pull`, `studio_change`, `local_push_request`, `validation_error`, `operation_status`.
  - Message buffer that replays missed updates after MV3 service worker idle reconnects.
- **Browser extension** (`@pavibe/extension`, Chrome/Edge MV3):
  - Status pill injected into Power Apps Studio.
  - Pull Studio → Local: captures the App-level YAML, splits into per-screen files.
  - Push Local → Studio: replaces each screen via paste-first + cleanup (delete original, rename `_1` back).
  - Trusted input via the `debugger` permission — synthetic Ctrl+C/Ctrl+V/Delete/F2 fall through to `chrome.debugger` for events Studio honors.
  - Service-worker keepalive via `chrome.alarms` to survive the MV3 30 s idle timeout.
- **Examples**: `examples/habit-tracker/` — a self-contained single-screen app showcasing collections, `ForAll`/`Patch`, time-aware UI, and a Gallery. Validates against schema + Power Fx in CI.
- **Docs**: README, `docs/architecture.md`, `docs/protocol.md`, `docs/known-limitations.md`, CONTRIBUTING.

### Known issues

See [`docs/known-limitations.md`](docs/known-limitations.md). Highlights:

- Push speed: ~1.5–2 s per screen. Big apps with many screens take noticeable time.
- Push does not yet remove screens that exist in Studio but were deleted locally (no diff against current Studio state).
- Operation completion is reported optimistically (timer-based) without per-message acks.
