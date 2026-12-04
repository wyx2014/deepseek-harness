/**
 * Host diagnostics service: structured rolling JSONL logging (`host-*.jsonl`, `mcp-*.jsonl`),
 * Cordis `ctx.logger` bridge (covering ERROR/INFO/WARN), Host `process.stderr` capture,
 * precision secret redaction (`redactionVersion: 2`), and user-initiated schema v2 ZIP bundle
 * collection + authenticated `POST /api/diagnostics.bundle` streaming route.
 *
 * @module @deepseek-ai/dsh-host-diagnostics
 */

import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Service, type Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-mcp-client'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import {
  collectDiagnosticBundle,
  pruneStaleDiagnosticBundles,
  type TrackedMcpServerState,
} from './bundle.ts'
import {
  attachCordisFileExporter,
  EARLY_HOST_LOGGER_SYMBOL,
  installStderrCapture,
  type CordisExporterLevel,
  type EarlyHostLoggerAttachment,
} from './cordis-bridge.ts'
import { maskSecrets } from './redaction.ts'
import { RollingJsonlWriter } from './rolling-writer.ts'
import {
  DEFAULT_COMPACT_MAX_COMPRESSED_BYTES,
  DEFAULT_MAX_COMPRESSED_BYTES,
  DEFAULT_MAX_CRASH_FILES,
  DEFAULT_MAX_ENTRY_CHARS,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_PNPM_LOG_FILES,
  DEFAULT_MAX_TOTAL_LOG_BYTES,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TMP_TTL_MS,
  DIAGNOSTICS_BUNDLE_PATH,
  type DiagnosticLogInput,
  type DiagnosticLogSource,
  type DiagnosticsBundleOptions,
  type DiagnosticsBundleProfile,
  type DiagnosticsBundleResult,
  type DiagnosticsEnvironmentContributor,
} from './types.ts'

export {
  attachCordisFileExporter,
  BOOT_LOG_BUFFER_SYMBOL,
  EARLY_HOST_LOGGER_SYMBOL,
  installStderrCapture,
  resolveCordisLoggerThreshold,
} from './cordis-bridge.ts'
export type {
  BufferedCordisMessage,
  CordisExporterLevel,
  EarlyHostLoggerAttachment,
} from './cordis-bridge.ts'
export {
  formatLocalIso,
  localDateStamp,
  maskSecrets,
  redactStructuredValue,
  sanitizeUrlForLog,
  serializeError,
  truncateCodePoints,
} from './redaction.ts'
export {
  normalizeDiagnosticEntry,
  normalizeModuleName,
  RollingJsonlWriter,
} from './rolling-writer.ts'
export type { RollingJsonlWriterOptions } from './rolling-writer.ts'
export { pruneStaleDiagnosticBundles } from './bundle.ts'
export {
  DEFAULT_COMPACT_MAX_COMPRESSED_BYTES,
  DEFAULT_MAX_COMPRESSED_BYTES,
  DEFAULT_MAX_CRASH_FILES,
  DEFAULT_MAX_ENTRY_CHARS,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_PNPM_LOG_FILES,
  DEFAULT_MAX_TOTAL_LOG_BYTES,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TMP_TTL_MS,
  DEFAULT_WINDOW_HOURS,
  DIAGNOSTICS_BUNDLE_PATH,
  DIAGNOSTICS_SCHEMA_VERSION,
  REDACTION_VERSION,
} from './types.ts'
export type {
  DiagnosticErrorInfo,
  DiagnosticLogEntry,
  DiagnosticLogInput,
  DiagnosticLogLevel,
  DiagnosticLogSource,
  DiagnosticProcess,
  DiagnosticsBundleOptions,
  DiagnosticsBundleProfile,
  DiagnosticsBundleResult,
  DiagnosticsEnvironmentContributor,
  DiagnosticsManifest,
  DiagnosticsManifestCounts,
  DiagnosticsManifestFile,
  DiagnosticsTopError,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    diagnostics: DiagnosticsService
  }
}

/** Configuration accepted by {@link DiagnosticsService}. */
export interface DiagnosticsConfig {
  /** Directory holding rolling Host and MCP JSONL logs. Defaults to `$DSH_HOME/logs/host`. */
  readonly logsDir?: string
  /** Temporary directory holding exported `diag-<uuid>.zip` archives. Defaults to `$DSH_HOME/tmp/diagnostics`. */
  readonly tmpDir?: string
  /** Optional Electron Desktop logs directory (`DSH_DESKTOP_LOGS_DIR`). */
  readonly desktopLogsDir?: string
  /** Per-file byte ceiling before daily rotation (default 10 MiB). */
  readonly maxFileBytes?: number
  /** Aggregate byte ceiling across managed Host/MCP JSONL logs (default 200 MiB). */
  readonly maxTotalBytes?: number
  /** Local log retention period in days (default 7). */
  readonly retentionDays?: number
  /** Per-string UTF-16 code-point cap before truncation (default 16384). */
  readonly maxEntryChars?: number
  /** Cordis logger verbosity ceiling (`warn` covers ERROR/INFO/WARN; `debug` adds DEBUG). */
  readonly loggerLevel?: CordisExporterLevel
  /** Whether to capture Host `process.stderr` lines into structured `warn` logs (default true). */
  readonly captureStderr?: boolean
  /** Default compressed byte cap for `profile: 'full'` bundles (default 50 MiB). */
  readonly maxCompressedBytes?: number
  /** Default compressed byte cap for `profile: 'compact'` bundles (default 8 MiB). */
  readonly compactMaxCompressedBytes?: number
  /** Maximum number of crash logs collected per bundle (default 5). */
  readonly maxCrashFiles?: number
  /** Maximum number of recent plugin-manager `pnpm.log` files collected per bundle (default 5). */
  readonly maxPnpmLogFiles?: number
  /** Age ceiling before stale temporary bundle archives are removed (ms, default 1 hour). */
  readonly tmpTtlMs?: number
}

interface DiagnosticsConnection {
  readonly fetch: {
    register(route: {
      readonly path: string
      readonly methods: readonly ('POST')[]
      readonly requestBody: 'buffered'
      readonly fetch: (request: Request) => Promise<Response>
    }): () => Promise<void>
  }
}

/**
 * Install an early rolling JSONL writer, Cordis `FileExporter`, and `process.stderr` capture
 * before plugins load, attaching it to `ctx` so {@link DiagnosticsService} adopts it seamlessly.
 * @param ctx - Root Host Cordis context during early boot (`prepare` stage).
 * @param options - Rolling log directory and limits.
 * @returns Disposer releasing early capture hooks and open file descriptors.
 */
export function installEarlyHostDiagnostics(
  ctx: Context,
  options: {
    readonly logsDir?: string
    readonly maxFileBytes?: number
    readonly maxTotalBytes?: number
    readonly retentionDays?: number
    readonly maxEntryChars?: number
    readonly loggerLevel?: CordisExporterLevel
    readonly captureStderr?: boolean
  } = {},
): () => void {
  const logsDir = options.logsDir ?? join(resolveDshHome(), 'logs', 'host')
  const writer = new RollingJsonlWriter({
    dir: logsDir,
    defaultProcess: 'host',
    managedPrefixes: ['host', 'mcp'],
    ...options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes },
    ...options.maxTotalBytes === undefined ? {} : { maxTotalBytes: options.maxTotalBytes },
    ...options.retentionDays === undefined ? {} : { retentionDays: options.retentionDays },
    ...options.maxEntryChars === undefined ? {} : { maxEntryChars: options.maxEntryChars },
  })
  const exportedSns = new Set<number>()
  const disposeExporter = attachCordisFileExporter(ctx, (entry) => { writer.write(entry) }, {
    level: options.loggerLevel ?? 'warn',
    maxLength: options.maxEntryChars ?? DEFAULT_MAX_ENTRY_CHARS,
    exportedSns,
  })
  const disposeStderr = options.captureStderr === false
    ? () => {}
    : installStderrCapture(process.stderr, (line) => {
      writer.write({
        level: 'warn',
        process: 'host',
        module: 'stderr',
        event: 'process.stderr',
        msg: line,
      })
    })
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    disposeStderr()
    disposeExporter()
    writer.dispose()
  }
  const attachment: EarlyHostLoggerAttachment = {
    logsDir,
    exportedSns,
    write: (entry) => { writer.write(entry) },
    dispose,
  }
  Reflect.set(ctx, EARLY_HOST_LOGGER_SYMBOL, attachment)
  return dispose
}

function parseBundleRequestBody(raw: unknown): { ok: true; options: DiagnosticsBundleOptions } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, options: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'diagnostics bundle request body must be a JSON object' }
  }
  const body = raw as Record<string, unknown>
  const options: {
    windowHours?: number
    maxCompressedBytes?: number
    sessionId?: string
    includeSession?: boolean
    includeCrashes?: boolean
    profile?: DiagnosticsBundleProfile
  } = {}
  if (body.windowHours !== undefined) {
    if (typeof body.windowHours !== 'number' || !Number.isFinite(body.windowHours) || body.windowHours <= 0 || body.windowHours > 24 * 30) {
      return { ok: false, error: 'windowHours must be a positive number up to 720' }
    }
    options.windowHours = body.windowHours
  }
  if (body.maxCompressedBytes !== undefined) {
    if (typeof body.maxCompressedBytes !== 'number' || !Number.isInteger(body.maxCompressedBytes) || body.maxCompressedBytes < 4096) {
      return { ok: false, error: 'maxCompressedBytes must be an integer of at least 4096' }
    }
    options.maxCompressedBytes = body.maxCompressedBytes
  }
  if (body.sessionId !== undefined) {
    if (typeof body.sessionId !== 'string') {
      return { ok: false, error: 'sessionId must be a string' }
    }
    options.sessionId = body.sessionId
  }
  if (body.includeSession !== undefined) {
    if (typeof body.includeSession !== 'boolean') {
      return { ok: false, error: 'includeSession must be a boolean' }
    }
    options.includeSession = body.includeSession
  }
  if (body.includeCrashes !== undefined) {
    if (typeof body.includeCrashes !== 'boolean') {
      return { ok: false, error: 'includeCrashes must be a boolean' }
    }
    options.includeCrashes = body.includeCrashes
  }
  if (body.profile !== undefined) {
    if (body.profile !== 'full' && body.profile !== 'compact') {
      return { ok: false, error: 'profile must be "full" or "compact"' }
    }
    options.profile = body.profile
  }
  return { ok: true, options }
}

/**
 * Host Cordis service (`ctx.diagnostics`) owning local rolling JSONL persistence,
 * environment contributors, custom log sources, and user-initiated ZIP bundle export.
 */
export class DiagnosticsService extends Service {
  static Config: Schema<DiagnosticsConfig> = Schema.object({
    logsDir: Schema.string().description('Directory for Host and MCP rolling JSONL logs.'),
    tmpDir: Schema.string().description('Temporary directory for generated diagnostic ZIP archives.'),
    desktopLogsDir: Schema.string().description('Optional Electron Desktop logs directory.'),
    maxFileBytes: Schema.number().step(1).min(4096).default(DEFAULT_MAX_FILE_BYTES),
    maxTotalBytes: Schema.number().step(1).min(4096).default(DEFAULT_MAX_TOTAL_LOG_BYTES),
    retentionDays: Schema.number().step(1).min(1).default(DEFAULT_RETENTION_DAYS),
    maxEntryChars: Schema.number().step(1).min(256).default(DEFAULT_MAX_ENTRY_CHARS),
    loggerLevel: Schema.union([Schema.const('warn'), Schema.const('debug')]).default('warn'),
    captureStderr: Schema.boolean().default(true),
    maxCompressedBytes: Schema.number().step(1).min(4096).default(DEFAULT_MAX_COMPRESSED_BYTES),
    compactMaxCompressedBytes: Schema.number().step(1).min(4096).default(DEFAULT_COMPACT_MAX_COMPRESSED_BYTES),
    maxCrashFiles: Schema.number().step(1).min(1).default(DEFAULT_MAX_CRASH_FILES),
    maxPnpmLogFiles: Schema.number().step(1).min(1).default(DEFAULT_MAX_PNPM_LOG_FILES),
    tmpTtlMs: Schema.number().step(1).min(1000).default(DEFAULT_TMP_TTL_MS),
  })

  private readonly logsDir: string
  private readonly tmpDir: string
  private readonly desktopLogsDir: string | undefined
  private readonly maxCompressedBytes: number
  private readonly compactMaxCompressedBytes: number
  private readonly maxCrashFiles: number
  private readonly maxPnpmLogFiles: number
  private readonly tmpTtlMs: number
  private readonly contributors = new Map<string, DiagnosticsEnvironmentContributor>()
  private readonly logSources = new Map<string, DiagnosticLogSource>()
  private readonly mcpServers = new Map<string, TrackedMcpServerState>()
  private readonly writer: RollingJsonlWriter | undefined
  private readonly earlyAttachment: EarlyHostLoggerAttachment | undefined

  /**
   * @param ctx - Host Cordis context.
   * @param config - Validated retention, redaction, and bundle budget settings.
   */
  constructor(ctx: Context, config: DiagnosticsConfig = {}) {
    super(ctx, 'diagnostics')
    const resolved = DiagnosticsService.Config(config) as Required<Omit<DiagnosticsConfig, 'logsDir' | 'tmpDir' | 'desktopLogsDir'>> & Pick<DiagnosticsConfig, 'logsDir' | 'tmpDir' | 'desktopLogsDir'>
    this.logsDir = resolved.logsDir ?? join(resolveDshHome(), 'logs', 'host')
    this.tmpDir = resolved.tmpDir ?? join(resolveDshHome(), 'tmp', 'diagnostics')
    const configuredDesktopLogs = resolved.desktopLogsDir ?? process.env.DSH_DESKTOP_LOGS_DIR
    this.desktopLogsDir = configuredDesktopLogs !== undefined && configuredDesktopLogs.trim().length > 0
      ? configuredDesktopLogs
      : undefined
    this.maxCompressedBytes = resolved.maxCompressedBytes
    this.compactMaxCompressedBytes = resolved.compactMaxCompressedBytes
    this.maxCrashFiles = resolved.maxCrashFiles
    this.maxPnpmLogFiles = resolved.maxPnpmLogFiles
    this.tmpTtlMs = resolved.tmpTtlMs

    const existingEarly = Reflect.get(ctx.root, EARLY_HOST_LOGGER_SYMBOL) as EarlyHostLoggerAttachment | undefined
    if (existingEarly !== undefined && existingEarly.logsDir === this.logsDir) {
      this.earlyAttachment = existingEarly
    } else {
      const writer = new RollingJsonlWriter({
        dir: this.logsDir,
        defaultProcess: 'host',
        managedPrefixes: ['host', 'mcp'],
        maxFileBytes: resolved.maxFileBytes,
        maxTotalBytes: resolved.maxTotalBytes,
        retentionDays: resolved.retentionDays,
        maxEntryChars: resolved.maxEntryChars,
      })
      this.writer = writer
      const disposeExporter = attachCordisFileExporter(ctx, (entry) => { writer.write(entry) }, {
        level: resolved.loggerLevel,
        maxLength: resolved.maxEntryChars,
        ...existingEarly === undefined ? {} : { exportedSns: existingEarly.exportedSns },
      })
      const disposeStderr = resolved.captureStderr && existingEarly === undefined
        ? installStderrCapture(process.stderr, (line) => {
          writer.write({
            level: 'warn',
            process: 'host',
            module: 'stderr',
            event: 'process.stderr',
            msg: line,
          })
        })
        : () => {}
      ctx.effect(() => () => {
        disposeStderr()
        disposeExporter()
        writer.dispose()
      }, 'diagnostics: rolling writer and logger bridge')
    }

    ctx.on('mcp/connection-status', (status) => {
      const previous = this.mcpServers.get(status.serverName)
      this.mcpServers.set(status.serverName, {
        name: status.serverName,
        ...previous?.transport === undefined ? {} : { transport: previous.transport },
        state: status.state,
        toolCount: status.toolCount,
        lastError: status.state === 'connected' ? null : (previous?.lastError ?? null),
      })
    })

    void pruneStaleDiagnosticBundles(this.tmpDir, this.tmpTtlMs)

    ctx.inject(['connection'], (connCtx) => {
      const connection = Reflect.get(connCtx, 'connection') as DiagnosticsConnection
      connCtx.effect(
        () => connection.fetch.register({
          path: DIAGNOSTICS_BUNDLE_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: request => this.handleBundleHttpRequest(request),
        }),
        'diagnostics: POST /api/diagnostics.bundle route',
      )
    })
  }

  /**
   * Append one structured diagnostic log entry to the active rolling JSONL log.
   * MCP entries (`process === 'mcp'`) write to `mcp-YYYY-MM-DD.jsonl`; Host entries write to `host-YYYY-MM-DD.jsonl`.
   * @param entry - Structured log input (redacted before persistence).
   */
  log(entry: DiagnosticLogInput): void {
    if (entry.module === 'mcp' && entry.data !== undefined && typeof entry.data.serverName === 'string') {
      const serverName = entry.data.serverName
      const previous = this.mcpServers.get(serverName)
      const rawTransport = entry.data.transport
      const transport = rawTransport === 'stdio'
        ? 'stdio'
        : rawTransport === 'http' || rawTransport === 'streamable-http'
          ? 'http'
          : previous?.transport
      const lastError = entry.level === 'error' || entry.level === 'warn'
        ? maskSecrets(entry.msg)
        : (entry.event === 'mcp.connected' || entry.event === 'mcp.connect.completed' ? null : (previous?.lastError ?? null))
      this.mcpServers.set(serverName, {
        name: serverName,
        ...transport === undefined ? {} : { transport },
        state: previous?.state ?? 'connecting',
        toolCount: previous?.toolCount ?? 0,
        lastError,
      })
    }
    if (this.writer !== undefined) {
      this.writer.write(entry)
      return
    }
    this.earlyAttachment?.write(entry)
  }

  /**
   * Apply redactionVersion 2 rules to arbitrary text.
   * @param text - Raw input string.
   * @returns Redacted string preserving diagnostic codes and IDs.
   */
  maskSecrets(text: string): string {
    return maskSecrets(text)
  }

  /**
   * Register an environment contributor merged into `environment.json` during bundle collection.
   * @param id - Unique contributor identifier.
   * @param contributor - Sync or async callback returning redacted environment metadata.
   * @returns Disposer unregistering the contributor.
   */
  registerEnvironmentContributor(id: string, contributor: DiagnosticsEnvironmentContributor): () => void {
    if (id.trim().length === 0) throw new Error('diagnostics: contributor id must be non-empty')
    const dispose = this.ctx.effect(() => {
      this.contributors.set(id, contributor)
      return () => {
        if (this.contributors.get(id) === contributor) this.contributors.delete(id)
      }
    }, `diagnostics.registerEnvironmentContributor(${id})`)
    return () => { void dispose() }
  }

  /**
   * Register an additional log file or directory collected into diagnostic bundles.
   * @param id - Unique source identifier.
   * @param source - Directory or single file definition and archive target.
   * @returns Disposer unregistering the log source.
   */
  registerLogSource(id: string, source: DiagnosticLogSource): () => void {
    if (id.trim().length === 0) throw new Error('diagnostics: log source id must be non-empty')
    if (source.dir === undefined && source.file === undefined) {
      throw new Error(`diagnostics: log source "${id}" must set dir or file`)
    }
    const dispose = this.ctx.effect(() => {
      this.logSources.set(id, source)
      return () => {
        if (this.logSources.get(id) === source) this.logSources.delete(id)
      }
    }, `diagnostics.registerLogSource(${id})`)
    return () => { void dispose() }
  }

  /**
   * Collect a schema v2 diagnostic ZIP archive into `$DSH_HOME/tmp/diagnostics/diag-<uuid>.zip`.
   * Callers own invoking `result.dispose()` after reading or streaming the archive.
   * @param options - Optional collection window, size cap, profile, session, and crash flags.
   * @returns Path, byte length, SHA-256 digest, manifest, and disposer.
   */
  async collectBundle(options: DiagnosticsBundleOptions = {}): Promise<DiagnosticsBundleResult> {
    const profile: DiagnosticsBundleProfile = options.profile === 'compact' ? 'compact' : 'full'
    const configuredMax = profile === 'compact' ? this.compactMaxCompressedBytes : this.maxCompressedBytes
    const profileDir = this.ctx.get('profileContext')?.dir
    return collectDiagnosticBundle({
      ctx: this.ctx,
      logsDir: this.logsDir,
      tmpDir: this.tmpDir,
      ...this.desktopLogsDir === undefined ? {} : { desktopLogsDir: this.desktopLogsDir },
      ...profileDir === undefined ? {} : { profileDir },
      maxCrashFiles: this.maxCrashFiles,
      maxPnpmLogFiles: this.maxPnpmLogFiles,
      tmpTtlMs: this.tmpTtlMs,
      contributors: this.contributors,
      logSources: this.logSources,
      mcpServers: this.mcpServers,
    }, {
      ...options,
      profile,
      maxCompressedBytes: options.maxCompressedBytes ?? configuredMax,
    })
  }

  private async handleBundleHttpRequest(request: Request): Promise<Response> {
    const text = await request.text()
    let rawBody: unknown
    if (text.trim().length > 0) {
      try {
        rawBody = JSON.parse(text)
      } catch (_invalidJson) {
        return new Response(JSON.stringify({ error: 'invalid JSON body' }), {
          status: 400,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        })
      }
    }
    const parsed = parseBundleRequestBody(rawBody)
    if (!parsed.ok) {
      return new Response(JSON.stringify({ error: parsed.error }), {
        status: 400,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      })
    }
    let result: DiagnosticsBundleResult
    try {
      result = await this.collectBundle(parsed.options)
    } catch (error) {
      this.log({
        level: 'error',
        module: 'diagnostics',
        event: 'diagnostics.bundle.failed',
        msg: 'Failed to collect diagnostic bundle',
        error,
      })
      return new Response(JSON.stringify({ error: 'failed to collect diagnostic bundle' }), {
        status: 500,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      })
    }

    const nodeStream = createReadStream(result.zipPath)
    const cleanup = (): void => { void result.dispose() }
    nodeStream.once('close', cleanup)
    nodeStream.once('error', cleanup)
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>
    return new Response(webStream, {
      status: 200,
      headers: {
        'content-type': 'application/zip',
        'content-disposition': 'attachment; filename="dsh-diagnostics.zip"',
        'content-length': String(result.sizeBytes),
        'cache-control': 'no-store',
        'x-diagnostics-sha256': result.sha256,
      },
    })
  }
}

export default DiagnosticsService
