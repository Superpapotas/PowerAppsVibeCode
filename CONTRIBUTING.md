# Contributing

Thanks for your interest in PAVibeCode! This is a young, opinionated project — please open an issue before sending a large PR.

## Setup

```bash
git clone <repo>
cd PAVibeCode
npm install
npm test          # daemon + parser tests
npm run build     # daemon + extension dist outputs
```

You'll need:
- Node 20+
- Chrome or Edge (for testing the extension)
- (optional) `pac` CLI for the `pavibe pull` command — install from <https://aka.ms/pacinstall>

## Running the daemon locally

```bash
node packages/daemon/dist/cli.js init ./demo
node packages/daemon/dist/cli.js sync --workspace ./demo
```

## Loading the extension

1. `npm run ext:build`
2. Open `chrome://extensions`, enable Developer Mode.
3. Click "Load unpacked" and pick `packages/extension/dist`.

## Codebase tour

- `packages/daemon/src/yaml.ts` — Power Fx YAML parse / serialize / diff. Heart of the project. Always covered by tests.
- `packages/daemon/src/watcher.ts` — file watching + diff emission.
- `packages/daemon/src/server.ts` — WS server with token auth.
- `packages/daemon/src/cli.ts` — `pavibe` command.
- `packages/extension/src/background.ts` — WS client, reconnects, broadcasts to content scripts.
- `packages/extension/src/content.ts` — runs in Studio tab, owns the status pill.
- `packages/extension/src/studio.ts` — **the fragile DOM bridge to Power Apps Studio.** All Studio selectors live here.

When Microsoft changes Studio and the extension breaks, the fix is almost always in `studio.ts`.

## Tests

- Daemon: vitest unit tests + WebSocket integration tests.
- Extension: typecheck only for v0.1. We're building Playwright DOM-mock tests for `studio.ts` next.

## What we won't merge (yet)

- Reverse sync (Studio → file). Planned for v0.2 with conflict resolution.
- LLM-specific code paths. The project is intentionally LLM-agnostic — anything that talks to a specific provider belongs in a separate package.
- Anything that requires a Power Platform login from the daemon.

## Code style

- TypeScript strict mode.
- No emojis in code or commit messages.
- Comments only when the *why* is non-obvious.
- Prefer explicit types over inference at API boundaries.
