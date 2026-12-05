/** Shared vocabulary and protocol constants for Host diagnostics logging and bundle export. */

/** Redaction specification revision stamped into diagnostic manifests. */
export const REDACTION_VERSION = 2 as const
/** Diagnostic bundle archive schema revision stamped into `manifest.json`. */
export const DIAGNOSTICS_SCHEMA_VERSION = 2 as const
/** Authenticated Host route that streams one freshly collected diagnostic ZIP bundle. */
export const DIAGNOSTICS_BUNDLE_PATH = '/api/diagnostics.bundle'
/** Hard compressed ZIP byte ceiling enforced across single-tier diagnostic bundles (10 MiB). */
export const MAX_BUNDLE_BYTES = 10 * 1024 * 1024
/** Internal defaults for rolling retention, entry size limits, and diagnostic bundle collection. */
export const DIAG_DEFAULTS = {
  windowHours: 24,
  retentionDays: 7,
  maxTotalLogBytes: 200 * 1024 * 1024,
  maxFileBytes: 10 * 1024 * 1024,
  maxEntryChars: 16_384,
  maxCrashFiles: 5,
  tmpTtlMs: 60 * 60 * 1000,
} as const

/** Log severity accepted by structured JSONL records. */
export type DiagnosticLogLevel = 'debug' | 'info' | 'warn' | 'error'
/** Process lane recorded in structured JSONL logs and archive layout. */
export type DiagnosticProcess = 'main' | 'host' | 'renderer'
/** Callback that contributes redacted key-value sections to `environment.json`. */
export type DiagnosticsEnvironmentContributor = () => Record<string, unknown> | Promise<Record<string, unknown>>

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

/** Canonical persisted JSONL record emitted by Main, Host, and Renderer lanes. */
export interface DiagnosticLogEntry extends Omit<DiagnosticLogInput, 'ts' | 'process' | 'error'> {
  readonly ts: string
  readonly process: DiagnosticProcess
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

/** Request options accepted by `DiagnosticsService.collectBundle()` and `POST /api/diagnostics.bundle`. */
export interface DiagnosticsBundleOptions {
  readonly windowHours?: number
  readonly maxCompressedBytes?: number
  readonly sessionId?: string
  readonly includeSession?: boolean
  readonly includeCrashes?: boolean
}

/** Compact environment summary inlined into `manifest.json` for lightweight consumers. */
export interface DiagnosticsEnvironmentSummary {
  readonly appVersion: string
  readonly dshVersion: string
  readonly platform: string
  readonly arch: string
  readonly osRelease: string
  readonly hubEnv: string
  readonly model: string
  readonly fallbackActive: boolean
  readonly proxyConfigured: boolean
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

/** Complete schema v2 `manifest.json` written at the root of every diagnostic ZIP archive. */
export interface DiagnosticsManifest {
  readonly schemaVersion: typeof DIAGNOSTICS_SCHEMA_VERSION
  readonly generatedAt: string
  readonly windowHours: number
  readonly maxBytes: number
  readonly redactionVersion: typeof REDACTION_VERSION
  readonly hasSession: boolean
  readonly sessionId?: string
  readonly truncated: boolean
  readonly omittedLines: number
  readonly omittedTimeRange: { readonly from: string; readonly to: string } | null
  readonly counts: {
    readonly totalLines: number
    readonly error: number
    readonly warn: number
    readonly info: number
    readonly debug: number
    readonly crashes: number
  }
  readonly modules: readonly string[]
  readonly processes: readonly DiagnosticProcess[]
  readonly environment: DiagnosticsEnvironmentSummary
  readonly topErrors: readonly DiagnosticsTopError[]
  readonly files: ReadonlyArray<{ readonly path: string; readonly bytes: number; readonly lines?: number; readonly truncated: boolean }>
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
