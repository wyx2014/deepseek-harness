/**
 * Electron Main & Renderer structured JSONL logger (`main-*.jsonl`, `renderer-*.jsonl`),
 * `runtime-env.json` writer, non-fatal `uncaughtExceptionMonitor` hook, storm rate limiting, and atomic ZIP export.
 */

import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs'
import { rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { release } from 'node:os'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Event as ElectronEvent, WebContents } from 'electron'
import {
  DIAGNOSTICS_BUNDLE_PATH, formatLocalIso, RollingJsonlWriter, sanitizeUrlForLog,
  type DiagnosticLogInput, type DiagnosticLogLevel,
} from '@deepseek-ai/dsh-host-diagnostics'
import type { DesktopDiagnosticsExportResult, DesktopRendererLogEntry } from './ipc.ts'

/** Runtime environment facts persisted into `<logsDir>/runtime-env.json`. */
export interface DesktopRuntimeEnvInfo {
  readonly appName: string
  readonly appVersion: string
  readonly dshVersion: string
  readonly electronVersion: string
  readonly chromeVersion: string
  readonly nodeVersion: string
  readonly locale: string
}

/** Configuration accepted by {@link DesktopFileLogger}. */
export interface DesktopFileLoggerOptions {
  readonly logsDir: string
  readonly maxFileBytes?: number
  readonly maxTotalBytes?: number
  readonly retentionDays?: number
  readonly maxEntryChars?: number
  readonly rendererRateLimitMax?: number
  readonly rendererRateLimitWindowMs?: number
  readonly now?: () => Date
}

/** Minimal WebContents surface required by {@link DesktopFileLogger.attachWebContents}. */
export interface ObservableWebContents { on(event: string, listener: (...args: never[]) => void): unknown }

/** Minimal process surface accepted by {@link attachMainProcessErrorLogging}. */
export interface MainErrorMonitorTarget {
  on(event: 'uncaughtExceptionMonitor', listener: (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => void): unknown
  off(event: 'uncaughtExceptionMonitor', listener: (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => void): unknown
}

interface RateLimitState { windowStartMs: number; windowCount: number; suppressedCount: number }
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const trimOpt = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)

/**
 * Validate and normalize an untrusted renderer IPC diagnostic log payload while bounding `data` size.
 * @param raw - Untrusted value received over Electron IPC.
 * @returns Sanitized renderer entry, or `undefined` when invalid.
 */
export function parseRendererLogEntry(raw: unknown): DesktopRendererLogEntry | undefined {
  if (!isObj(raw)) return undefined
  const level = raw.level
  if ((level !== 'debug' && level !== 'info' && level !== 'warn' && level !== 'error') || typeof raw.msg !== 'string' || raw.msg.trim().length === 0) return undefined
  let data: Record<string, unknown> | undefined
  if (isObj(raw.data)) {
    try { const j = JSON.stringify(raw.data); data = j.length <= 16_384 ? raw.data : { truncated: true, rawChars: j.length } }
    catch (_unserializable) { data = { truncated: true } }
  }
  const err = isObj(raw.error) ? {
    ...typeof raw.error.name === 'string' ? { name: raw.error.name } : {},
    ...typeof raw.error.message === 'string' ? { message: raw.error.message } : {},
    ...typeof raw.error.stack === 'string' ? { stack: raw.error.stack } : {},
  } : undefined
  const [mod, ev, sid] = [trimOpt(raw.module), trimOpt(raw.event), trimOpt(raw.sessionId)]
  return {
    level, msg: raw.msg, ...mod === undefined ? {} : { module: mod }, ...ev === undefined ? {} : { event: ev },
    ...sid === undefined ? {} : { sessionId: sid }, ...data === undefined ? {} : { data }, ...err === undefined ? {} : { error: err },
  }
}

/**
 * Verify that a renderer diagnostic IPC sender belongs to the primary product window main frame.
 * @param event - Incoming IPC event metadata.
 * @param mainWindow - Current primary desktop window, if open.
 * @param scheme - Trusted custom protocol scheme.
 * @returns `true` only for the live primary window main frame on `<scheme>://app/`.
 */
export function isValidRendererLogSender(
  event: { readonly sender: unknown; readonly senderFrame: { readonly url: string } | null },
  mainWindow: { readonly isDestroyed: () => boolean; readonly webContents: { readonly mainFrame: unknown } } | undefined,
  scheme: string,
): boolean {
  return mainWindow !== undefined && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents
    && event.senderFrame !== null && event.senderFrame === mainWindow.webContents.mainFrame
    && event.senderFrame.url.startsWith(`${scheme}://app/`)
}

/**
 * Observe Electron main-process uncaught exceptions and throwing rejections via `uncaughtExceptionMonitor`,
 * logging structured error records without calling `reportFatal()` or suppressing default handling.
 * @param logger - Target desktop file logger.
 * @param targetProcess - Process-like emitter to observe (defaults to `process`).
 * @returns Disposer removing the monitor listener.
 */
export function attachMainProcessErrorLogging(
  logger: Pick<DesktopFileLogger, 'log'>,
  targetProcess: MainErrorMonitorTarget = process,
): () => void {
  const listener = (error: Error, origin: NodeJS.UncaughtExceptionOrigin): void => {
    const isRej = origin === 'unhandledRejection'
    const message = error instanceof Error ? error.message : String(error)
    logger.log({
      level: 'error', process: 'main', module: 'crash',
      event: isRej ? 'main.unhandled-rejection' : 'main.uncaught-exception',
      msg: isRej ? `Main unhandled rejection: ${message}` : `Main uncaught exception: ${message}`, data: { origin }, error,
    })
  }
  targetProcess.on('uncaughtExceptionMonitor', listener)
  return () => { targetProcess.off('uncaughtExceptionMonitor', listener) }
}

/**
 * Stream a diagnostic ZIP bundle from Host `POST /api/diagnostics.bundle` to a temp sibling file
 * with a timeout and atomically rename into `targetPath`, keeping any existing target intact on failure.
 * @param params - Fetch client, Host URL, target path, raw options, logger, and optional timeout.
 * @returns Structured export result for the preload IPC caller.
 */
export async function exportDiagnosticsBundleToFile(params: {
  readonly hostUrl: string
  readonly hostFetch: (input: string, init?: RequestInit) => Promise<Response>
  readonly targetPath: string
  readonly rawOptions: unknown
  readonly logger: Pick<DesktopFileLogger, 'log'>
  readonly timeoutMs?: number
}): Promise<DesktopDiagnosticsExportResult> {
  const payload: Record<string, unknown> = {}
  if (isObj(params.rawOptions)) {
    const r = params.rawOptions
    if (typeof r.windowHours === 'number' && Number.isFinite(r.windowHours) && r.windowHours > 0) payload.windowHours = r.windowHours
    const sid = trimOpt(r.sessionId)
    if (sid !== undefined) payload.sessionId = sid
    if (typeof r.includeSession === 'boolean') payload.includeSession = r.includeSession
  }
  const tempPath = `${params.targetPath}.tmp-${String(process.pid)}-${String(Date.now())}`
  let tempCreated = false
  try {
    const res = await params.hostFetch(new URL(DIAGNOSTICS_BUNDLE_PATH, params.hostUrl).href, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(params.timeoutMs ?? 60_000),
    })
    if (!res.ok || res.body === null) {
      await res.body?.cancel()
      const reason = `Host diagnostics bundle request failed (HTTP ${String(res.status)})`
      params.logger.log({ level: 'error', process: 'main', module: 'diagnostics', event: 'diagnostics.export.failed', msg: reason, data: { httpStatus: res.status } })
      return { canceled: false, error: reason }
    }
    const body = res.body
    tempCreated = true
    const src = Readable.from((async function* () { for await (const c of body) yield c })())
    await pipeline(src, createWriteStream(tempPath, { mode: 0o600 }))
    await rename(tempPath, params.targetPath); tempCreated = false
    const { size } = await stat(params.targetPath)
    params.logger.log({ level: 'info', process: 'main', module: 'diagnostics', event: 'diagnostics.export.completed', msg: 'Exported diagnostic bundle to file', data: { sizeBytes: size } })
    return { canceled: false, filePath: params.targetPath, sizeBytes: size }
  } catch (error) {
    if (tempCreated) await unlink(tempPath).catch(() => undefined)
    const msg = error instanceof Error ? error.message : String(error)
    params.logger.log({ level: 'error', process: 'main', module: 'diagnostics', event: 'diagnostics.export.failed', msg: `Failed to export diagnostic bundle: ${msg}`, error })
    return { canceled: false, error: msg }
  }
}

/** Rolling JSONL logger for the Electron shell sharing redactionVersion 2 rules with Host diagnostics. */
export class DesktopFileLogger {
  readonly logsDir: string
  private readonly writer: RollingJsonlWriter
  private readonly now: () => Date
  private readonly rateMax: number
  private readonly rateWindowMs: number
  private readonly ipcLimit: RateLimitState = { windowStartMs: 0, windowCount: 0, suppressedCount: 0 }
  private readonly consoleLimit: RateLimitState = { windowStartMs: 0, windowCount: 0, suppressedCount: 0 }

  /** @param options - Logs directory, retention limits, and renderer storm protection. */
  constructor(options: DesktopFileLoggerOptions) {
    this.logsDir = options.logsDir; this.now = options.now ?? (() => new Date())
    this.rateMax = options.rendererRateLimitMax ?? 100; this.rateWindowMs = options.rendererRateLimitWindowMs ?? 10_000
    this.writer = new RollingJsonlWriter({
      dir: options.logsDir, defaultProcess: 'main', managedPrefixes: ['main', 'renderer'], now: this.now,
      ...options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes },
      ...options.maxTotalBytes === undefined ? {} : { maxTotalBytes: options.maxTotalBytes },
      ...options.retentionDays === undefined ? {} : { retentionDays: options.retentionDays },
      ...options.maxEntryChars === undefined ? {} : { maxEntryChars: options.maxEntryChars },
    })
  }

  /**
   * Append one structured diagnostic entry to `main-YYYY-MM-DD.jsonl` or `renderer-YYYY-MM-DD.jsonl`.
   * @param entry - Structured log record (redacted before persistence).
   */
  log(entry: DiagnosticLogInput): void {
    const lane = entry.process === 'renderer' ? 'renderer' : 'main'
    this.writer.write({ ...entry, process: lane }, lane)
  }

  private allow(state: RateLimitState, event: string, label: string): boolean {
    const nowMs = this.now().getTime()
    if (nowMs - state.windowStartMs >= this.rateWindowMs) {
      if (state.suppressedCount > 0) {
        this.log({ level: 'warn', process: 'renderer', module: 'diagnostics', event, msg: `Suppressed ${String(state.suppressedCount)} ${label} in the previous window`, data: { suppressedCount: state.suppressedCount } })
        state.suppressedCount = 0
      }
      state.windowStartMs = nowMs; state.windowCount = 0
    }
    if (state.windowCount >= this.rateMax) { state.suppressedCount += 1; return false }
    state.windowCount += 1; return true
  }

  /**
   * Persist one rate-limited renderer event received over Electron IPC into `renderer-YYYY-MM-DD.jsonl`.
   * @param entry - Validated renderer diagnostic record.
   * @returns Whether the event was accepted.
   */
  logRendererEvent(entry: DesktopRendererLogEntry): boolean {
    if (!this.allow(this.ipcLimit, 'renderer.log.throttled', 'renderer diagnostic events')) return false
    this.log({
      level: entry.level, process: 'renderer', module: entry.module ?? 'ui', msg: entry.msg,
      ...entry.event === undefined ? {} : { event: entry.event }, ...entry.sessionId === undefined ? {} : { sessionId: entry.sessionId },
      ...entry.data === undefined ? {} : { data: entry.data }, ...entry.error === undefined ? {} : { error: entry.error },
    })
    return true
  }

  /**
   * Write `<logsDir>/runtime-env.json` with mode `0o600` for Host bundle collection.
   * @param info - Running Electron/App/Chrome/Node/Locale metadata.
   */
  writeRuntimeEnv(info: DesktopRuntimeEnvInfo): void {
    const payload = {
      updatedAt: formatLocalIso(this.now()),
      app: { name: info.appName, version: info.appVersion, dshVersion: info.dshVersion },
      os: { platform: process.platform, release: release(), arch: process.arch },
      runtime: {
        node: info.nodeVersion, electron: info.electronVersion,
        chrome: info.chromeVersion, locale: info.locale, pid: process.pid,
      },
    }
    try {
      mkdirSync(this.logsDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(this.logsDir, 'runtime-env.json'), `${JSON.stringify(payload, undefined, 2)}\n`, { mode: 0o600 })
    } catch (error) { console.error('dsh desktop: failed to write runtime-env.json', error) }
  }

  /**
   * Attach structured diagnostics listeners to the primary Electron `WebContents`.
   * @param contents - Target Electron `WebContents`.
   * @param windowLabel - Stable identifier naming the owning window.
   * @param onConsoleError - Optional hook receiving formatted error-level lines.
   */
  attachWebContents(contents: WebContents | ObservableWebContents, windowLabel: string, onConsoleError?: (f: string) => void): void {
    const target = contents as WebContents
    const rLog = (
      level: DiagnosticLogLevel, module: string, event: string, msg: string, data: Record<string, unknown>, error?: unknown,
    ): void => {
      this.log({ level, process: 'renderer', module, event, msg, data: { window: windowLabel, ...data }, ...error === undefined ? {} : { error } })
    }
    target.on('console-message', (d) => {
      if (d.level !== 'error' && d.level !== 'warning') return
      const sourceId = sanitizeUrlForLog(d.sourceId)
      if (d.level === 'error') onConsoleError?.(`${sourceId}:${String(d.lineNumber)} ${d.message}`)
      if (this.allow(this.consoleLimit, 'renderer.console.throttled', 'renderer console messages')) {
        rLog(d.level === 'error' ? 'error' : 'warn', 'ui', 'renderer.console', d.message, { sourceId, lineNumber: d.lineNumber })
      }
    })
    target.on('render-process-gone', (_e: ElectronEvent, d) => { rLog('error', 'crash', 'renderer.process-gone', `Renderer process gone (${windowLabel}): ${d.reason}`, { reason: d.reason, exitCode: d.exitCode }) })
    target.on('unresponsive', () => { rLog('warn', 'ui', 'renderer.unresponsive', `Renderer became unresponsive (${windowLabel})`, {}) })
    target.on('did-fail-load', (_e: ElectronEvent, code, description, validatedURL, isMainFrame) => {
      if (code !== -3) rLog('error', 'ui', 'renderer.did-fail-load', `Renderer failed to load (${windowLabel}): ${String(code)} ${description}`, { code, description, url: sanitizeUrlForLog(validatedURL), isMainFrame })
    })
    target.on('preload-error', (_e: ElectronEvent, preloadPath, error) => { rLog('error', 'ui', 'renderer.preload-error', `Renderer preload failed (${windowLabel}): ${error.message}`, { preloadPath }, error) })
  }

  /** Close open rolling log descriptors cleanly on application exit. */
  dispose(): void { this.writer.dispose() }
}
