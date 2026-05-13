# Security policy

## Trust model

PAVibeCode runs entirely on your local machine. There is **no cloud component** — the daemon binds to `127.0.0.1`, the WebSocket protocol is authenticated by a UUID token written with mode `0600` to `~/.pavibe/token`, and Origin checks reject anything that isn't a `chrome-extension://` or `moz-extension://` caller.

The Chromium extension is granted the `debugger` permission so it can dispatch trusted Ctrl+C / Ctrl+V / Delete / F2 events that Power Apps Studio honors. **That permission lets the extension automate any tab it's invoked on.** PAVibeCode only attaches/detaches it transiently against the active Power Apps Studio tab — see `dispatchTrustedKey` and `pullViaDebuggerCopy` in `packages/extension/src/background.ts`.

## Reporting a vulnerability

If you find a security issue, please **do not open a public issue.** Instead:

1. Open a [GitHub Security Advisory](https://github.com/superpapotas/PAVibeCode/security/advisories/new) on this repo (preferred).
2. Or email the maintainer privately (see the repository `README.md` for current contact).

We'll respond within 5 business days. Once a fix is ready, we'll coordinate disclosure with you.

## Scope

In scope:

- Authentication bypass on the local WebSocket.
- Origin / CSRF issues that let a non-extension caller drive the daemon.
- Privilege escalation through the bundled `debugger` permission (e.g. a way for arbitrary websites to trick the extension into attaching to them).
- Reading or modifying files outside the configured workspace.

Out of scope:

- Bugs that require a local attacker who already has the user's `~/.pavibe/token`.
- Bugs in Power Apps Studio itself.
- Issues that only apply when the user has manually altered the extension's bundled code.
