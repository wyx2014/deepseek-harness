/** Shared vocabulary and protocol constants for Host diagnostics logging and bundle export. */

/** Redaction specification revision stamped into diagnostic manifests. */
export const REDACTION_VERSION = 2 as const

/** Diagnostic bundle archive schema revision stamped into `manifest.json`. */
export const DIAGNOSTICS_SCHEMA_VERSION = 2 as const

/** Authenticated Host route that streams one freshly collected diagnostic ZIP bundle. */
export const DIAGNOSTICS_BUNDLE_PATH = '/api/diagnostics.bundle'

/** Default compressed ZIP budget for full diagnostic bundles (50 MiB). */
export const DEFAULT_MAX_COMPRESSED_BYTES = 52_428_800

/** Default compressed ZIP budget for compact diagnostic bundles (8 MiB, used on HTTP 413 fallback). */
export const DEFAULT_COMPACT_MAX_COMPRESSED_BYTES = 8 * 1024 * 1024

/** Default rolling lookback window for bundle log collection (hours). */
export const DEFAULT_WINDOW_HOURS = 24

/** Default local rolling-log retention window (days). */
export const DEFAULT_RETENTION_DAYS = 7

/** Default local rolling-log aggregate disk budget (200 MiB). */
export const DEFAULT_MAX_TOTAL_LOG_BYTES = 200 * 1024 * 1024

/** Default per-file size threshold before rotating a daily JSONL file (10 MiB). */
export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024

/** Default per-string UTF-16 code-point limit before safe truncation. */
export const DEFAULT_MAX_ENTRY_CHARS = 16_384

/** Default cap on crash reports collected into one diagnostic bundle. */
export const DEFAULT_MAX_CRASH_FILES = 5

/** Default cap on recent failed plugin-manager pnpm logs collected into one diagnostic bundle. */
export const DEFAULT_MAX_PNPM_LOG_FILES = 5

/** Default age ceiling before stale temporary bundle archives are removed (1 hour). */
export const DEFAULT_TMP_TTL_MS = 60 * 60 * 1000

/** Log severity accepted by structured JSONL records. */
export type DiagnosticLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** Process lane recorded in structured JSONL logs and archive layout. */
export type DiagnosticProcess = 'main' | 'host' | 'renderer' | 'mcp'

/** Redacted structured error facts attached to a diagnostic log record. */
export interface DiagnosticErrorInfo {
  readonly name?: string
  readonly message: string
  readonly code?: string
  readonly osCode?: string
  readonly syscall?: string
  readonly cause?: string
  readonly stack?: string
}

/** Caller input to `DiagnosticsService.log()` or rolling writers. */
export interface DiagnosticLogInput {
  readonly ts?: string | undefined
  readonly level: DiagnosticLogLevel
  readonly process?: DiagnosticProcess | undefined
  readonly module: string
  readonly event?: string | undefined
  readonly msg: string
  readonly sessionId?: string | undefined
  readonly turnId?: string | undefined
  readonly requestId?: string | undefined
  readonly traceId?: string | undefined
  readonly durationMs?: number | undefined
  readonly data?: Record<string, unknown> | undefined
  readonly error?: unknown
}

/** Canonical persisted JSONL record emitted by Main, Host, Renderer, and MCP lanes. */
export interface DiagnosticLogEntry {
  readonly ts: string
  readonly level: DiagnosticLogLevel
  readonly process: DiagnosticProcess
  readonly module: string
  readonly event?: string
  readonly msg: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly requestId?: string
  readonly traceId?: string
  readonly durationMs?: number
  readonly data?: Record<string, unknown>
  readonly error?: DiagnosticErrorInfo
}

/** External file or directory log source registered with `DiagnosticsService.registerLogSource()`. */
export interface DiagnosticLogSource {
  readonly dir?: string
  readonly file?: string
  readonly pattern?: RegExp
  readonly archiveDir: string
  readonly process?: DiagnosticProcess
  readonly maxFiles?: number
}

/** Callback that contributes redacted key-value sections to `environment.json`. */
export type DiagnosticsEnvironmentContributor = () => Record<string, unknown> | Promise<Record<string, unknown>>

/** Bundle collection profile controlling the default compressed byte budget. */
export type DiagnosticsBundleProfile = 'full' | 'compact'

/** Request options accepted by `DiagnosticsService.collectBundle()` and `POST /api/diagnostics.bundle`. */
export interface DiagnosticsBundleOptions {
  readonly windowHours?: number
  readonly maxCompressedBytes?: number
  readonly sessionId?: string
  readonly includeSession?: boolean
  readonly includeCrashes?: boolean
  readonly profile?: DiagnosticsBundleProfile
}

/** Aggregated error or warning fingerprint summarized in `manifest.json`. */
export interface DiagnosticsTopError {
  readonly ts: string
  readonly level: 'error' | 'warn'
  readonly process: DiagnosticProcess
  readonly module: string
  readonly event?: string
  readonly msg: string
  readonly sessionId?: string
  readonly requestId?: string
  readonly count: number
}

/** Per-file inventory line stored in `manifest.json`. */
export interface DiagnosticsManifestFile {
  readonly path: string
  readonly bytes: number
  readonly lines?: number
  readonly truncated: boolean
}

/** Precomputed severity and crash totals stored in `manifest.json`. */
export interface DiagnosticsManifestCounts {
  readonly totalLines: number
  readonly error: number
  readonly warn: number
  readonly info: number
  readonly debug: number
  readonly crashes: number
}

/** Complete schema v2 `manifest.json` written at the root of every diagnostic ZIP archive. */
export interface DiagnosticsManifest {
  readonly schemaVersion: typeof DIAGNOSTICS_SCHEMA_VERSION
  readonly generatedAt: string
  readonly windowHours: number
  readonly profile: DiagnosticsBundleProfile
  readonly redactionVersion: typeof REDACTION_VERSION
  readonly hasSession: boolean
  readonly sessionId?: string
  readonly counts: DiagnosticsManifestCounts
  readonly modules: readonly string[]
  readonly processes: readonly DiagnosticProcess[]
  readonly topErrors: readonly DiagnosticsTopError[]
  readonly files: readonly DiagnosticsManifestFile[]
  readonly omitted: readonly string[]
}

/** Output handle returned by `DiagnosticsService.collectBundle()`. */
export interface DiagnosticsBundleResult {
  readonly zipPath: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly manifest: DiagnosticsManifest
  readonly dispose: () => Promise<void>
}
