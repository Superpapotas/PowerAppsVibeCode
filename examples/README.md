# Examples

Standalone Power Apps canvas apps in the official Source Code format (`Src/<screen>.pa.yaml`, per [Microsoft's pa-yaml v3.0 schema](https://github.com/microsoft/PowerApps-Tooling/blob/master/schemas/pa-yaml/v3.0/pa.schema.yaml)). Each app is small, self-contained (no external data sources), and validated in CI against both the official schema and our Power Fx linter.

Use them to:

- Sanity-check a fresh PAVibeCode install: `init` a workspace, copy the example's `Src/` into it, run `sync`, and `Push Local → Studio`.
- Hand to an AI agent as a starting point: "take this app and add a streak chart" works because the YAML is plain text.

| App | Screens | Showcases |
|---|---|---|
| [habit-tracker](./habit-tracker/) | 1 (`scrHabits`) | collections, `ForAll`/`Patch`, time-aware greeting, Gallery bound to local data |

Want to contribute another example? Aim for under 250 lines of YAML, no external connectors, valid Power Fx that compiles cleanly in Studio.
