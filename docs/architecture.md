# Architecture

PAVibeCode is two pieces working over a local WebSocket: a Node.js **daemon** and a Chrome/Edge **browser extension**. Together they make a folder of Power Fx YAML files behave like a live source for Power Apps Studio.

## Goals

1. **AI-CLI-agnostic.** Any tool that edits files (Claude Code, Codex CLI, OpenCode, KiloCode, plain `sed`) works without a special integration.
2. **Filesystem is the source of truth.** Studio is a live preview; v0.1 is one-way file → Studio.
3. **Local-only by default.** No cloud roundtrips, no telemetry, no API keys handled by us.

## Layers

```
                  ┌──────────────────────────────────┐
       AI CLI ──▶ │  ./my-app/Src/scrHome.pa.yaml    │ (source of truth)
                  └─────────────┬────────────────────┘
                                │ chokidar
                                ▼
                  ┌──────────────────────────────────┐
                  │  pavibe daemon                   │
                  │  ─ yaml.ts: parse, diff, slice   │
                  │  ─ watcher.ts: debounce changes  │
                  │  ─ server.ts: WS, token auth     │
                  └─────────────┬────────────────────┘
                                │ ws://127.0.0.1:7878
                                ▼
                  ┌──────────────────────────────────┐
                  │  pavibe browser extension (MV3)  │
                  │  ─ background: WS client         │
                  │  ─ content: status pill UI       │
                  │  ─ studio: DOM bridge (fragile)  │
                  └─────────────┬────────────────────┘
                                │ DOM + clipboard
                                ▼
                       Power Apps Studio
```

## Data model

`yaml.ts` parses the Power Fx YAML into:

```ts
interface Screen { name; properties: Record<string,string>; children: Control[] }
interface Control { name; control?; variant?; properties; children: Control[] }
```

Every Power Fx expression is preserved verbatim as a string (including the leading `=`). The parser does not interpret formulas; it only round-trips YAML.

## Change detection

When a file changes, the watcher:

1. Reads and parses the file.
2. Compares to the in-memory snapshot of the previous parse.
3. Emits one message per changed control:
   - `update_control` for modifications/additions (with the control's full YAML)
   - `remove_control` for deletions
   - `update_screen` if screen-level properties changed (full screen YAML)

This is intentionally coarse: the extension only needs to apply control-level updates, which match the granularity of Studio's clipboard format.

## Why a browser extension and not Playwright?

- Users already have PA Studio open in their browser; reusing that session avoids a second login flow.
- The extension is invisible until needed (status pill).
- Playwright would lock the browser into automation mode and break user workflows.

## Why YAML and not the binary `.msapp`?

- Power Fx YAML is the format the maker portal exposes via right-click copy/paste.
- It's the format `pac canvas unpack` produces.
- It's text — diffable, mergeable, AI-friendly.

The daemon never opens the binary `.msapp` itself; that round-trip stays in `pac` (or a future replacement).

## Boundaries we don't cross in v0.1

- We don't sync changes from Studio back to disk (v0.2).
- We don't validate Power Fx (v0.2).
- We don't talk to Dataverse / Power Platform APIs.
- We don't manage auth into Power Apps; the user logs in normally in their browser.

## Trust model

- Daemon binds to `127.0.0.1` only.
- WebSocket auth is a UUID token written to `~/.pavibe/token` with mode 0600.
- Origin checks accept `chrome-extension://` and `moz-extension://` schemes (real auth is the token).
- The extension never exfiltrates data: it only forwards what the daemon sends.
