# Known limitations (v0.1)

## File → Studio is best-effort

The extension drives Studio via DOM events and clipboard primitives that are not part of any documented API. Microsoft can change the Studio markup at any time and break us. When that happens:

- All Studio-specific selectors live in `packages/extension/src/studio.ts`.
- The fix is usually a one-file PR.

## Only top-level controls reliably resolved

`studio.ts` walks the path of control names and clicks each one. Nested controls inside containers or galleries may not expand correctly yet. Edits to top-level screen children work; edits inside `Container.Content` may not.

## Reverse sync is opt-in and clipboard-based

When `Reverse sync` is enabled in the extension popup, PAVibeCode captures Studio edits by simulating `Ctrl+C` on the previously-selected control whenever the tree selection changes, then reads the system clipboard. **This overwrites whatever you had on the system clipboard** — that's why it's off by default.

Caveats:

- Selection changes in nested containers may not produce a sensible (`screen`, `path`) pair if Studio's tree level attribution is non-monotonic. Top-level controls are reliable.
- If Studio renames a control, the capture's name won't match the path; the daemon rejects the change with a `name mismatch` reason rather than risk a corrupting write.
- Captures fire at most once every 800 ms, so rapid selection sweeps don't hammer the clipboard.

## Studio refuses to delete the only screen — we keep a `Screen1` placeholder

Power Apps Studio's tree hides / disables the **Delete** option on a screen's `...` menu when that screen is the only one in the app. Because PAVibeCode replaces screens by paste-then-delete, this would leave us unable to clean up the original after a push when only one screen exists.

Convention: PAVibeCode treats certain screen names as **Studio-owned safety screens**. By default that list is `["Screen1"]` (configurable in `pavibe.config.json` via `safetyScreens`). The daemon never writes these screens to your workspace on a pull, and never tries to push them. Keep Studio's default `Screen1` around (empty is fine) and every other screen stays cleanly replaceable.

If you rename or delete your `Screen1` manually in Studio, replace it with another placeholder and update `safetyScreens` to match.

## Schema validation uses an upstream schema (with one local patch)

PAVibeCode validates every parsed YAML against the official Microsoft Power Apps source schema (pa-yaml v3.0) bundled from
[`microsoft/PowerApps-Tooling`](https://github.com/microsoft/PowerApps-Tooling/blob/master/schemas/pa-yaml/v3.0/pa.schema.yaml).

The bundled copy contains one local fix: the regex for `CodeComponent-ComponentName` is missing an opening `(` upstream which makes Ajv (and any compliant JSON Schema validator) reject the file. We patch it from
`^([a-zA-Z][a-zA-Z0-9]{1,7})_)?(\w+\.)+(\w+)(\([0-9a-f-]{36}\))?$`
to
`^(([a-zA-Z][a-zA-Z0-9]{1,7})_)?(\w+\.)+(\w+)(\([0-9a-f-]{36}\))?$`.

Worth filing upstream when there's a moment.

## `pac canvas pack/unpack` is deprecated

Microsoft has marked `pac canvas` as deprecated, pushing users toward Power Platform Git Integration. We use it only for the bootstrap (`pavibe pull <msapp>`). When/if it's removed, we'll replace it with a direct `.msapp` (zip + JSON) reader.

## Origins of paste behaviour

The clipboard format produced by Studio's right-click → copy on a control is a YAML subset that has never been formally documented as a public format. We mirror what we observe. For unfamiliar control types, the paste may fail silently — please open an issue with the control type and a sample YAML.

## Native Ctrl+C / Ctrl+V are synthetic

PAVibeCode dispatches synthetic Ctrl+C / Ctrl+V keyboard events at the Studio DOM. Studio (and Fluent UI) sometimes ignores synthetic events that have `isTrusted=false`. When that happens, push/pull operations surface a clear error in the popup rather than silently failing. There is no `debugger` permission anymore — it was removed because the cost (privileged automation prompt every session) outweighed the benefit for the cases we have today.

## File watching on Windows / OneDrive

On Windows, file events for files inside a OneDrive-synced folder can be delayed or missed. If you see the daemon not reacting to your saves:

- Move your workspace out of OneDrive.
- Or run the daemon under WSL with the workspace on the Linux filesystem.
