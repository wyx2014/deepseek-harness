---
description: "Configure local rolling JSONL diagnostics, precision secret redaction, and user-initiated diagnostic ZIP bundle export."
kind: "package-reference"
---

# @deepseek-ai/dsh-host-diagnostics

English | [中文](README.zh.md)

## Summary

Provide local structured JSONL diagnostics (`host-YYYY-MM-DD.jsonl` and `mcp-YYYY-MM-DD.jsonl`), precision secret redaction (`redactionVersion: 2`), Cordis logger bridging across `ERROR`, `INFO`, and `WARN`, and user-initiated schema v2 diagnostic ZIP bundle collection behind `ctx.diagnostics` and `POST /api/diagnostics.bundle`. Nothing is uploaded or reported automatically; bundles are generated only on explicit user or caller request.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `@deepseek-ai/dsh-host-diagnostics` in a Host Cordis composition. The Web and Desktop bundle mounts it under id `diagnostics`, writing rolling logs into `$DSH_HOME/logs/host` and temporary bundles into `$DSH_HOME/tmp/diagnostics`.

```yaml
- id: diagnostics
  name: '@deepseek-ai/dsh-host-diagnostics'
  config:
    logsDir: !!js dshHomePath('logs', 'host')
    tmpDir: !!js dshHomePath('tmp', 'diagnostics')
    desktopLogsDir: !!js process.env.DSH_DESKTOP_LOGS_DIR
```

| Field | Default | Meaning |
|---|---|---|
| `logsDir` | `$DSH_HOME/logs/host` | Directory for Host and MCP rolling JSONL logs |
| `tmpDir` | `$DSH_HOME/tmp/diagnostics` | Temporary directory for generated `diag-<uuid>.zip` bundles |
| `desktopLogsDir` | `DSH_DESKTOP_LOGS_DIR` | Optional Electron Desktop logs directory containing `main-*.jsonl`, `renderer-*.jsonl`, `runtime-env.json`, and `crash-*.log` |
| `maxFileBytes` | `10485760` | Single-file byte cap before daily rotation to `.1` / `.2` |
| `maxTotalBytes` | `209715200` | Aggregate byte cap across managed rolling logs in `logsDir` |
| `retentionDays` | `7` | Retention window in days before oldest managed log files are deleted |
| `maxEntryChars` | `16384` | Per-string UTF-16 code-point limit before truncation |
| `loggerLevel` | `warn` | Cordis logger verbosity (`warn` captures `ERROR`/`INFO`/`WARN`; `debug` adds `DEBUG`) |
| `captureStderr` | `true` | Capture Host `process.stderr` lines into redacted structured `warn` records |
| `maxCompressedBytes` | `52428800` | Default compressed ZIP byte cap for `profile: 'full'` bundles (50 MiB) |
| `compactMaxCompressedBytes` | `8388608` | Default compressed ZIP byte cap for `profile: 'compact'` bundles (8 MiB) |
| `maxCrashFiles` | `5` | Maximum number of crash logs included per bundle |
| `maxPnpmLogFiles` | `5` | Maximum number of recent failed plugin-manager `pnpm.log` files included per bundle |
| `tmpTtlMs` | `3600000` | Age ceiling before stale temporary bundle archives are removed |

Plugins inject or read `ctx.get('diagnostics')` to emit structured entries (`log`), redact text (`maskSecrets`), contribute fields to `environment.json` (`registerEnvironmentContributor`), add external log sources (`registerLogSource`), or assemble a ZIP archive (`collectBundle`). When `connection` is mounted, the plugin registers the authenticated owner-only route `POST /api/diagnostics.bundle`, which streams the ZIP archive with `Cache-Control: no-store` and deletes the temporary file once streaming finishes or aborts.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`RollingJsonlWriter` writes redacted UTF-8 JSONL lines with `0o600` permissions, rotates daily files when `maxFileBytes` is exceeded, and prunes files exceeding `retentionDays` or `maxTotalBytes`. `attachCordisFileExporter` installs an explicit Cordis exporter with `levels: { default: LoggerLevel.WARN }` (or `LoggerLevel.DEBUG`) so Cordis `WARN(2)` records are not dropped by the default `INFO(1)` threshold, and replays pre-startup buffers deduplicated by sequence number. `collectDiagnosticBundle` enforces strict `P0 > P1 > P2` priority budgets so `info`/`debug` volume never evicts `error`/`warn` entries, crash files, `environment.json`, or `manifest.json`, and excludes binary session media files when exporting a session.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Session log export](../../session-query/session-log-export/README.md) — full session + attachment export for end users.
- [Testing policy](../../../docs/testing.md) — unit coverage and route testing rules.

-----

<a id="model-experience"></a>
## Model Experience

None, as local diagnostic logging and user-initiated bundle export never contribute prompt sections, tools, or model requests.

#### KV Cache effect

None; diagnostic logging and bundle export do not alter model requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

Diagnostics collection remains limited to the following capabilities.

- Diagnostic bundles are generated only on explicit user or caller invocation; automatic background uploading is intentionally unsupported.
- Session exports inside diagnostic bundles omit binary media and file attachment payloads by design, retaining only the redacted JSONL event metadata.
- Log files written directly by external processes outside `RollingJsonlWriter` are redacted again during bundle collection rather than in place on disk.

<a id="dev-note"></a>
### Dev Note

None.
