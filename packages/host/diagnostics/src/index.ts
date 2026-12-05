/**
 * Host diagnostics service: rolling JSONL logging (`host-*.jsonl`), Cordis `ctx.logger` bridge,
 * rate-limited Host `process.stderr` capture (`info`), redaction v2, and single-tier 10 MiB ZIP export.
 * @module @deepseek-ai/dsh-host-diagnostics
 */

import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Service, type Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-mcp-client'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { collectDiagnosticBundle, pruneStaleDiagnosticBundles, type TrackedMcpServerState } from './bundle.ts'
import {
  attachCordisFileExporter, EARLY_HOST_LOGGER_SYMBOL, installStderrCapture,
  type CordisExporterLevel, type EarlyHostLoggerAttachment,
} from './cordis-bridge.ts'
import { maskSecrets } from './redaction.ts'
import { RollingJsonlWriter } from './rolling-writer.ts'
import {
  DIAG_DEFAULTS, DIAGNOSTICS_BUNDLE_PATH, MAX_BUNDLE_BYTES,
  type DiagnosticLogInput, type DiagnosticLogSource, type DiagnosticsBundleOptions,
  type DiagnosticsBundleResult, type DiagnosticsEnvironmentContributor,
} from './types.ts'

export { formatLocalIso, localDateStamp, maskSecrets, sanitizeUrlForLog } from './redaction.ts'
export { RollingJsonlWriter, type RollingJsonlWriterOptions } from './rolling-writer.ts'
export { DIAGNOSTICS_BUNDLE_PATH, DIAGNOSTICS_SCHEMA_VERSION, MAX_BUNDLE_BYTES, REDACTION_VERSION } from './types.ts'
export type { CordisExporterLevel } from './cordis-bridge.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { diagnostics: DiagnosticsService }
}

/** Configuration accepted by {@link DiagnosticsService}. */
export interface DiagnosticsConfig {
  /** Directory for Host rolling JSONL logs. */
  readonly logsDir?: string
  /** Temporary directory for generated diagnostic ZIP archives. */
  readonly tmpDir?: string
  /** Optional Electron Desktop logs directory. */
  readonly desktopLogsDir?: string
  /** Single-file byte cap before rotating a daily JSONL file. */
  readonly maxFileBytes?: number
  /** Aggregate disk budget across managed Host JSONL files. */
  readonly maxTotalBytes?: number
  /** Days to retain managed JSONL and crash logs. */
  readonly retentionDays?: number
  /** Per-field UTF-16 code-point limit before truncation. */
  readonly maxEntryChars?: number
  /** Cordis logger verbosity (`warn` captures ERROR/INFO/WARN; `debug` adds DEBUG). */
  readonly loggerLevel?: CordisExporterLevel
  /** Capture Host `process.stderr` lines into rate-limited `info` records. */
  readonly captureStderr?: boolean
  /** Default compressed ZIP budget for diagnostic bundles (clamped to 10 MiB). */
  readonly maxCompressedBytes?: number
  /** Maximum number of crash logs included per bundle. */
  readonly maxCrashFiles?: number
  /** Age ceiling in milliseconds before stale temporary bundles are pruned. */
  readonly tmpTtlMs?: number
}

/** Options accepted by {@link installEarlyHostDiagnostics}. */
export type EarlyHostDiagnosticsOptions = Pick<
  DiagnosticsConfig,
  'logsDir' | 'maxFileBytes' | 'maxTotalBytes' | 'retentionDays' | 'maxEntryChars' | 'loggerLevel' | 'captureStderr'
>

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

interface SharedInFlightBundle { readonly promise: Promise<DiagnosticsBundleResult>; refs: number }
type MutableBundleOptions = { -readonly [K in keyof DiagnosticsBundleOptions]: DiagnosticsBundleOptions[K] }
type ResolvedConfig = Required<Omit<DiagnosticsConfig, 'logsDir' | 'tmpDir' | 'desktopLogsDir'>>
  & Pick<DiagnosticsConfig, 'logsDir' | 'tmpDir' | 'desktopLogsDir'>

function attachHostStderr(writer: RollingJsonlWriter): () => void {
  return installStderrCapture(
    process.stderr,
    (line) => { writer.write({ level: 'info', process: 'host', module: 'stderr', event: 'process.stderr', msg: line }) },
    { onOmitted: (n) => { writer.write({ level: 'info', process: 'host', module: 'stderr', event: 'process.stderr', msg: `omitted ${String(n)} stderr lines`, data: { omitted: n } }) } },
  )
}

/**
 * Install an early rolling JSONL writer, Cordis `FileExporter`, and rate-limited `process.stderr`
 * capture before plugins load, attaching it to `ctx` so {@link DiagnosticsService} adopts and reconfigures it.
 * @param ctx - Root Host Cordis context during early boot (`prepare` stage).
 * @param options - Initial rolling log directory and limits.
 * @returns Disposer releasing early capture hooks and open file descriptors.
 */
export function installEarlyHostDiagnostics(ctx: Context, options: EarlyHostDiagnosticsOptions = {}): () => void {
  const logsDir = options.logsDir ?? join(resolveDshHome(), 'logs', 'host')
  const writer = new RollingJsonlWriter({
    dir: logsDir, defaultProcess: 'host', managedPrefixes: ['host'],
    ...options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes },
    ...options.maxTotalBytes === undefined ? {} : { maxTotalBytes: options.maxTotalBytes },
    ...options.retentionDays === undefined ? {} : { retentionDays: options.retentionDays },
    ...options.maxEntryChars === undefined ? {} : { maxEntryChars: options.maxEntryChars },
  })
  const exportedSns = new Set<number>()
  let disposeExp = attachCordisFileExporter(ctx, (e) => { writer.write(e) }, {
    level: options.loggerLevel ?? 'warn', maxLength: options.maxEntryChars ?? DIAG_DEFAULTS.maxEntryChars, exportedSns,
  })
  let [stderrOn, disposed] = [options.captureStderr !== false, false]
  let disposeStderr: () => void = stderrOn ? attachHostStderr(writer) : () => {}
  const attachment: EarlyHostLoggerAttachment = {
    logsDir, exportedSns,
    write: (e) => { writer.write(e) },
    reconfigure: (next) => {
      if (disposed) return
      writer.reconfigure(next); disposeExp()
      disposeExp = attachCordisFileExporter(
        ctx, (e) => { writer.write(e) },
        { level: next.loggerLevel, maxLength: next.maxEntryChars, exportedSns },
      )
      if (next.captureStderr !== stderrOn) {
        disposeStderr(); stderrOn = next.captureStderr
        disposeStderr = stderrOn ? attachHostStderr(writer) : () => {}
      }
    },
    dispose: () => { if (!disposed) { disposed = true; disposeStderr(); disposeExp(); writer.dispose() } },
  }
  Reflect.set(ctx, EARLY_HOST_LOGGER_SYMBOL, attachment)
  return attachment.dispose
}

function parseBundleBody(raw: unknown): { ok: true; options: DiagnosticsBundleOptions } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, options: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'request body must be a JSON object' }
  const [b, o]: [Record<string, unknown>, MutableBundleOptions] = [raw as Record<string, unknown>, {}]
  if (b.windowHours !== undefined) {
    if (typeof b.windowHours !== 'number' || !Number.isFinite(b.windowHours) || b.windowHours <= 0 || b.windowHours > 720) return { ok: false, error: 'windowHours must be a positive number up to 720' }
    o.windowHours = b.windowHours
  }
  if (b.maxCompressedBytes !== undefined) {
    if (typeof b.maxCompressedBytes !== 'number' || !Number.isInteger(b.maxCompressedBytes) || b.maxCompressedBytes < 4096 || b.maxCompressedBytes > MAX_BUNDLE_BYTES) return { ok: false, error: `maxCompressedBytes must be an integer between 4096 and ${String(MAX_BUNDLE_BYTES)}` }
    o.maxCompressedBytes = b.maxCompressedBytes
  }
  if (b.sessionId !== undefined) { if (typeof b.sessionId !== 'string') return { ok: false, error: 'sessionId must be a string' }; o.sessionId = b.sessionId }
  if (b.includeSession !== undefined) { if (typeof b.includeSession !== 'boolean') return { ok: false, error: 'includeSession must be a boolean' }; o.includeSession = b.includeSession }
  if (b.includeCrashes !== undefined) { if (typeof b.includeCrashes !== 'boolean') return { ok: false, error: 'includeCrashes must be a boolean' }; o.includeCrashes = b.includeCrashes }
  if (b.profile !== undefined) return { ok: false, error: 'profile is no longer supported; bundles use a single 10 MiB cap' }
  return { ok: true, options: o }
}

const jsonError = (status: number, error: string): Response =>
  new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

/** Host Cordis service (`ctx.diagnostics`) owning rolling JSONL logs and single-tier 10 MiB ZIP export. */
export class DiagnosticsService extends Service {
  static Config: Schema<DiagnosticsConfig> = Schema.object({
    logsDir: Schema.string().description('Directory for Host rolling JSONL logs.'),
    tmpDir: Schema.string().description('Temporary directory for generated diagnostic ZIP archives.'),
    desktopLogsDir: Schema.string().description('Optional Electron Desktop logs directory.'),
    maxFileBytes: Schema.number().step(1).min(4096).default(DIAG_DEFAULTS.maxFileBytes),
    maxTotalBytes: Schema.number().step(1).min(4096).default(DIAG_DEFAULTS.maxTotalLogBytes),
    retentionDays: Schema.number().step(1).min(1).default(DIAG_DEFAULTS.retentionDays),
    maxEntryChars: Schema.number().step(1).min(256).default(DIAG_DEFAULTS.maxEntryChars),
    loggerLevel: Schema.union([Schema.const('warn'), Schema.const('debug')]).default('warn'),
    captureStderr: Schema.boolean().default(true),
    maxCompressedBytes: Schema.number().step(1).min(4096).max(MAX_BUNDLE_BYTES).default(MAX_BUNDLE_BYTES),
    maxCrashFiles: Schema.number().step(1).min(1).default(DIAG_DEFAULTS.maxCrashFiles),
    tmpTtlMs: Schema.number().step(1).min(1000).default(DIAG_DEFAULTS.tmpTtlMs),
  })

  private readonly cfg: ResolvedConfig
  private readonly logsDir: string
  private readonly tmpDir: string
  private readonly desktopLogsDir: string | undefined
  private readonly contributors = new Map<string, DiagnosticsEnvironmentContributor>()
  private readonly logSources = new Map<string, DiagnosticLogSource>()
  private readonly mcpServers = new Map<string, TrackedMcpServerState>()
  private readonly inFlightBundles = new Map<string, SharedInFlightBundle>()
  private readonly writer: RollingJsonlWriter | undefined
  private readonly earlyAttachment: EarlyHostLoggerAttachment | undefined

  /** @param ctx - Host Cordis context. @param config - Validated retention and bundle settings. */
  constructor(ctx: Context, config: DiagnosticsConfig = {}) {
    super(ctx, 'diagnostics')
    const cfg = DiagnosticsService.Config(config) as ResolvedConfig
    this.cfg = cfg
    this.logsDir = cfg.logsDir ?? join(resolveDshHome(), 'logs', 'host')
    this.tmpDir = cfg.tmpDir ?? join(resolveDshHome(), 'tmp', 'diagnostics')
    const deskDir = cfg.desktopLogsDir ?? process.env.DSH_DESKTOP_LOGS_DIR
    this.desktopLogsDir = deskDir !== undefined && deskDir.trim().length > 0 ? deskDir : undefined

    const early = Reflect.get(ctx.root, EARLY_HOST_LOGGER_SYMBOL) as EarlyHostLoggerAttachment | undefined
    if (early !== undefined && early.logsDir === this.logsDir) {
      early.reconfigure(cfg); this.earlyAttachment = early
    } else {
      const writer = new RollingJsonlWriter({
        dir: this.logsDir, defaultProcess: 'host', managedPrefixes: ['host'],
        maxFileBytes: cfg.maxFileBytes, maxTotalBytes: cfg.maxTotalBytes,
        retentionDays: cfg.retentionDays, maxEntryChars: cfg.maxEntryChars,
      })
      this.writer = writer
      const disposeExp = attachCordisFileExporter(ctx, (e) => { writer.write(e) }, {
        level: cfg.loggerLevel, maxLength: cfg.maxEntryChars, ...early === undefined ? {} : { exportedSns: early.exportedSns },
      })
      const disposeStderr = cfg.captureStderr && early === undefined ? attachHostStderr(writer) : () => {}
      ctx.effect(() => () => { disposeStderr(); disposeExp(); writer.dispose() }, 'diagnostics: rolling writer and logger bridge')
    }

    ctx.on('mcp/connection-status', (s) => {
      const prev = this.mcpServers.get(s.serverName)
      this.mcpServers.set(s.serverName, {
        name: s.serverName, ...prev?.transport === undefined ? {} : { transport: prev.transport },
        state: s.state, toolCount: s.toolCount, lastError: s.state === 'connected' ? null : (prev?.lastError ?? null),
      })
    })
    void pruneStaleDiagnosticBundles(this.tmpDir, cfg.tmpTtlMs)
    ctx.inject(['connection'], (connCtx) => {
      const conn = Reflect.get(connCtx, 'connection') as DiagnosticsConnection
      connCtx.effect(() => conn.fetch.register({
        path: DIAGNOSTICS_BUNDLE_PATH, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handleBundleHttpRequest(req),
      }), 'diagnostics: POST /api/diagnostics.bundle route')
    })
  }

  /**
   * Append one structured diagnostic log entry to `host-YYYY-MM-DD.jsonl`.
   * @param entry - Structured log input.
   */
  log(entry: DiagnosticLogInput): void {
    if (entry.module === 'mcp' && entry.data !== undefined && typeof entry.data.serverName === 'string') {
      const name = entry.data.serverName
      const [prev, raw] = [this.mcpServers.get(name), entry.data.transport]
      const transport = raw === 'stdio' ? 'stdio' : (raw === 'http' || raw === 'streamable-http' ? 'http' : prev?.transport)
      const lastError = entry.level === 'error' || entry.level === 'warn'
        ? maskSecrets(entry.msg)
        : (entry.event === 'mcp.connected' || entry.event === 'mcp.connect.completed' ? null : (prev?.lastError ?? null))
      this.mcpServers.set(name, { name, ...transport === undefined ? {} : { transport }, state: prev?.state ?? 'connecting', toolCount: prev?.toolCount ?? 0, lastError })
    }
    const normalized: DiagnosticLogInput = { ...entry, process: 'host' }
    if (this.writer !== undefined) this.writer.write(normalized, 'host')
    else this.earlyAttachment?.write(normalized)
  }

  /**
   * Apply redactionVersion 2 rules to arbitrary text.
   * @param text - Raw input string.
   * @returns Redacted string.
   */
  maskSecrets(text: string): string { return maskSecrets(text) }

  private registerMap<T>(map: Map<string, T>, id: string, value: T, label: string): () => void {
    const dispose = this.ctx.effect(() => { map.set(id, value); return () => { if (map.get(id) === value) map.delete(id) } }, `${label}(${id})`)
    return () => { void dispose() }
  }

  /**
   * Register an environment contributor merged into `environment.json`.
   * @param id - Contributor id.
   * @param contributor - Sync/async callback.
   * @returns Disposer.
   */
  registerEnvironmentContributor(id: string, contributor: DiagnosticsEnvironmentContributor): () => void {
    if (id.trim().length === 0) throw new Error('diagnostics: contributor id must be non-empty')
    return this.registerMap(this.contributors, id, contributor, 'diagnostics.registerEnvironmentContributor')
  }

  /**
   * Register an extra log source for diagnostic bundles.
   * @param id - Source id.
   * @param source - Directory or file definition.
   * @returns Disposer.
   */
  registerLogSource(id: string, source: DiagnosticLogSource): () => void {
    if (id.trim().length === 0) throw new Error('diagnostics: log source id must be non-empty')
    if (source.dir === undefined && source.file === undefined) throw new Error(`diagnostics: log source "${id}" must set dir or file`)
    return this.registerMap(this.logSources, id, source, 'diagnostics.registerLogSource')
  }

  /**
   * Collect a single-tier 10 MiB schema v2 diagnostic ZIP archive (single-flight).
   * @param options - Optional window, size cap, session, and crash flags.
   * @returns Bundle handle.
   */
  async collectBundle(options: DiagnosticsBundleOptions = {}): Promise<DiagnosticsBundleResult> {
    const windowHours = options.windowHours ?? DIAG_DEFAULTS.windowHours
    const maxCap = Math.min(this.cfg.maxCompressedBytes, MAX_BUNDLE_BYTES)
    const maxCompressedBytes = Math.min(Math.max(4096, Math.floor(options.maxCompressedBytes ?? maxCap)), MAX_BUNDLE_BYTES)
    const [includeSession, includeCrashes] = [options.includeSession ?? false, options.includeCrashes ?? true]
    const sessionId = includeSession ? (options.sessionId?.trim() ?? '') : ''
    const key = JSON.stringify({ windowHours, maxCompressedBytes, includeSession, sessionId, includeCrashes })
    let shared = this.inFlightBundles.get(key)
    if (shared === undefined) {
      const promise = collectDiagnosticBundle({
        ctx: this.ctx, logsDir: this.logsDir, tmpDir: this.tmpDir,
        ...this.desktopLogsDir === undefined ? {} : { desktopLogsDir: this.desktopLogsDir },
        retentionDays: this.cfg.retentionDays, maxCrashFiles: this.cfg.maxCrashFiles, tmpTtlMs: this.cfg.tmpTtlMs,
        contributors: this.contributors, logSources: this.logSources, mcpServers: this.mcpServers,
      }, { windowHours, maxCompressedBytes, includeSession, ...sessionId.length === 0 ? {} : { sessionId }, includeCrashes })
      shared = { promise, refs: 1 }; this.inFlightBundles.set(key, shared)
      const current = shared
      void promise.finally(() => { /* v8 ignore next */ if (this.inFlightBundles.get(key) === current) this.inFlightBundles.delete(key) })
    } else shared.refs += 1
    const [active, raw] = [shared, await shared.promise]
    let callerDisposed = false
    return {
      ...raw,
      dispose: async () => { if (!callerDisposed) { callerDisposed = true; active.refs -= 1; if (active.refs <= 0) await raw.dispose() } },
    }
  }

  private async handleBundleHttpRequest(request: Request): Promise<Response> {
    const text = await request.text()
    let rawBody: unknown
    if (text.trim().length > 0) { try { rawBody = JSON.parse(text) } catch (_invalidJson) { return jsonError(400, 'invalid JSON body') } }
    const parsed = parseBundleBody(rawBody)
    if (!parsed.ok) return jsonError(400, parsed.error)
    let result: DiagnosticsBundleResult
    try { result = await this.collectBundle(parsed.options) } catch (error) {
      this.log({ level: 'error', module: 'diagnostics', event: 'diagnostics.bundle.failed', msg: 'Failed to collect diagnostic bundle', error })
      return jsonError(500, 'failed to collect diagnostic bundle')
    }
    const [stream, cleanup] = [createReadStream(result.zipPath), (): void => { void result.dispose() }]
    stream.once('close', cleanup); stream.once('error', cleanup)
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
      status: 200,
      headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="dsh-diagnostics.zip"', 'content-length': String(result.sizeBytes), 'cache-control': 'no-store', 'x-diagnostics-sha256': result.sha256 },
    })
  }
}

export default DiagnosticsService
