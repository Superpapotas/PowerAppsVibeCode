# WebSocket protocol

Daemon ↔ extension messages are JSON over a single WebSocket. Versioned via the `v` field. The current version is **1**.

## Connection

```
ws://<host>:<port>/?token=<uuid>
```

- `host` defaults to `127.0.0.1`.
- `port` defaults to `7878`.
- `token` is the contents of `~/.pavibe/token`.

The daemon rejects:
- Wrong/missing token (HTTP 401).
- Origin not in the allowed list (HTTP 403). By default `chrome-extension://*` and `moz-extension://*` are allowed.

## Server → client

| `op` | Fields | Meaning |
|---|---|---|
| `hello` | `daemonVersion`, `workspace` | Sent on connect. |
| `update_control` | `id`, `screen`, `path[]`, `yaml` | Apply this YAML to the named control. `path` is the chain of ancestor names ending at the target. `yaml` is the single-control clipboard format. |
| `update_screen` | `id`, `screen`, `yaml` | Replace the screen wholesale. Used when screen-level properties change. |
| `remove_control` | `id`, `screen`, `path[]` | Delete the control at `path`. |
| `validation_error` | `id`, `screen`, `path[]`, `issues[]` | The local YAML failed Power Fx validation; nothing was pushed. Each issue has `property`, `message`, `excerpt`. |
| `operation_status` | `operationId`, `phase`, `message?`, `screenCount?` | Status update for an explicit pull/push operation. `phase` is `idle`, `pulling`, `writing`, `applying`, `done`, or `error`. |
| `push_app` | `id`, `operationId`, `yaml`, `screenCount` | Apply the daemon's current local app YAML to Studio. |
| `ping` | — | Liveness check; client should reply with `pong`. |

## Client → server

| `op` | Fields | Meaning |
|---|---|---|
| `ack` | `id` | Confirms a server message was applied successfully. |
| `error` | `id?`, `reason` | Could not apply; daemon should not retry automatically. |
| `studio_state` | `isOpen`, `appName?` | Reports whether a Studio app is open in the active tab. |
| `studio_change` | `screen`, `path[]`, `yaml` | Reverse sync: Studio's current state for this control. The daemon writes it to disk and updates its snapshot so the file event does not echo back as `update_control`. |
| `studio_pull` | `operationId`, `yaml`, `source?` | Explicit Studio → local pull. The extension captured full app YAML and the daemon writes one local screen file per screen. |
| `local_push_request` | `operationId` | Explicit local → Studio push. The daemon packages local screen files and responds with `push_app`. |
| `pong` | — | Reply to `ping`. |

## Versioning

Breaking changes bump `PROTOCOL_VERSION`. Both sides reject mismatched versions. The client should surface the mismatch to the user with instructions to upgrade.

## Example

```json
// server → client
{
  "v": 1,
  "op": "update_control",
  "id": "c8d8f3...",
  "screen": "scrForecast",
  "path": ["lblTitle"],
  "yaml": "- lblTitle:\n    Control: Label\n    Properties:\n      Text: =\"Forecast Semanal\"\n"
}

// client → server
{ "v": 1, "op": "ack", "id": "c8d8f3..." }
```
