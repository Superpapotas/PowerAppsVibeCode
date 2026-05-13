# PAVibeCode

[![CI](https://github.com/superpapotas/PAVibeCode/actions/workflows/ci.yml/badge.svg)](https://github.com/superpapotas/PAVibeCode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen.svg)](#)
[![Status: alpha](https://img.shields.io/badge/status-alpha-orange.svg)](#)

Live sync between local Power Fx YAML files and Power Apps Studio. Edit your canvas apps with **any AI coding CLI** — Claude Code, Codex CLI, OpenCode, KiloCode — as if they were a normal repo. Save the file, click Push, and Studio gets every change.

> Status: alpha. Daily-usable for single-screen apps and incremental edits. Multi-screen push works but is screen-by-screen (~1.5–2 s each).

## Why

Today, vibe-coding Power Apps means: right-click a control in the maker portal → copy → paste into a `.txt` → ask the AI to edit → delete the control in Studio → paste the result back. Every change. Every control.

PAVibeCode replaces that loop with a **filesystem watcher + Chromium extension bridge**. The local YAML files are the source of truth. AI agents work on plain files like in any repo. Studio becomes a render target you Push to and Pull from.

## How it works

```
[your AI CLI]  →  edits ./my-app/Screens/foo.fx.yaml
                       ↓
                pavibe daemon (local)
                       ↓ WebSocket (127.0.0.1:7878, token auth)
                pavibe Chromium extension
                       ↓ DOM + chrome.debugger trusted input
                Power Apps Studio (live)
```

- **AI CLI integration is zero.** Anything that edits files works — Claude Code, Codex, OpenCode, KiloCode, plain `sed`, your IDE.
- The daemon parses Power Fx YAML, validates against the official [pa-yaml v3.0 schema](https://github.com/microsoft/PowerApps-Tooling/blob/master/schemas/pa-yaml/v3.0/pa.schema.yaml) + a built-in Power Fx linter, and emits per-screen updates.
- The extension uses `chrome.debugger` to dispatch *trusted* Ctrl+C / Ctrl+V / Delete / F2 events that Studio honors — the synthetic-only path is unreliable.

## Quickstart

```bash
# 1. clone + install
git clone https://github.com/superpapotas/PAVibeCode.git
cd PAVibeCode
npm install
npm run build

# 2. boot a workspace from one of the examples
node packages/daemon/dist/cli.js init ./demo
cp -r examples/habit-tracker/Src/. ./demo/Src/

# 3. start the daemon
node packages/daemon/dist/cli.js sync --workspace ./demo
#    -> prints a token and the WebSocket URL

# 4. load the Chromium extension
#    open edge://extensions (or chrome://extensions)
#    enable Developer Mode → Load unpacked → packages/extension/dist
#    accept the permission prompts (powerapps.com, debugger)

# 5. in Power Apps Studio, open any canvas app (a blank one is fine).
#    Click the PAVibeCode toolbar icon. Paste your token. "Save & connect".

# 6. click "Push Local → Studio". The habit-tracker screen appears.

# 7. let your favourite AI loose on the YAML
claude "in scrHabits.pa.yaml, add a button to mark every habit done"
```

## Examples

| App | What it shows |
|---|---|
| [habit-tracker](examples/habit-tracker/) | Collections, `ForAll`/`Patch`, time-aware UI, Gallery bound to local data |

More to come — see [`examples/README.md`](examples/README.md).

## Roadmap

- **v0.1** — file → Studio sync ✓
- **v0.2** — schema validation, Power Fx pre-emit linter, screen-level push with paste-first cleanup, trusted input via `chrome.debugger` ✓
- **v0.3** — property-level edits via the formula bar (no more delete-then-paste cycle)
- **v0.4** — Power Fx language server (LSP) for any editor
- **v0.5** — MCP server with high-level tools (`refactor_screen`, `extract_component`, …)

## Workspace layout

Each PAVibeCode workspace mirrors the official Power Apps Source Code layout:

```
<workspace>/
├── Src/
│   ├── App.pa.yaml          (optional — App-level Properties)
│   ├── scrHome.pa.yaml      (one file per screen)
│   └── scrSettings.pa.yaml
├── Components/              (planned — not yet supported)
└── pavibe.config.json
```

See [Microsoft's source-code docs](https://learn.microsoft.com/en-us/power-apps/maker/canvas-apps/power-apps-yaml#source-code-payaml) for the canonical reference.

## Repo layout

```
packages/daemon/      Node.js daemon: file watcher, WS server, CLI, validators
packages/extension/   Chrome/Edge MV3 extension: Studio bridge, popup
examples/             Polished sample apps in Source Code (.pa.yaml) format
fixtures/             Real-world YAML used by the test suite
docs/                 Architecture, WS protocol, known limitations
```

## Documentation

- [Architecture overview](docs/architecture.md)
- [WebSocket protocol](docs/protocol.md)
- [Known limitations](docs/known-limitations.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Changelog](CHANGELOG.md)

## Notes for users on Windows / OneDrive

If your workspace lives in a OneDrive folder, file watching and `npm install` can be slow or unreliable. Keep the workspace under a non-synced path (e.g. `~/dev/pavibe/`) if you can.

## License

MIT — see [LICENSE](LICENSE).
