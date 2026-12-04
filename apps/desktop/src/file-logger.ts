/**
 * Persistent Electron Main & Renderer structured JSONL file logger (`main-YYYY-MM-DD.jsonl`
 * and `renderer-YYYY-MM-DD.jsonl`), `runtime-env.json` snapshot writer, `autoUpdater.logger`
 * bridge, renderer IPC storm rate limiter, and `WebContents` lifecycle diagnostics.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { release } from 'node:os'
import type { Event as ElectronEvent, WebContents } from 'electron'
import type { Logger as UpdaterLogger } from 'electron-updater'
import {
  formatLocalIso,
  RollingJsonlWriter,
  sanitizeUrlForLog,
  type DiagnosticLogInput,
  type DiagnosticLogLevel,
} from '@deepseek-ai/dsh-host-diagnostics'
import type { DesktopRendererLogEntry } from './ipc.ts'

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
  /** Maximum renderer IPC events accepted per sliding window before throttling (default 100). */
  readonly rendererRateLimitMax?: number
  /** Sliding window duration in ms for renderer IPC rate limiting (default 10000). */
  readonly rendererRateLimitWindowMs?: number
  readonly now?: () => Date
}

/** Minimal WebContents surface required by {@link DesktopFileLogger.attachWebContents}. */
export interface ObservableWebContents {
  on(event: string, listener: (...args: never[]) => void): unknown
}

const DEFAULT_RENDERER_RATE_LIMIT_MAX = 100
const DEFAULT_RENDERER_RATE_LIMIT_WINDOW_MS = 10_000

/**
 * Validate and normalize an untrusted renderer IPC diagnostic log payload.
 * @param raw - Untrusted value received over Electron IPC.
 * @returns Sanitized renderer entry, or `undefined` when invalid.
 */
export function parseRendererLogEntry(raw: unknown): DesktopRendererLogEntry | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const level = record.level
  if (level !== 'debug' && level !== 'info' && level !== 'warn' && level !== 'error') return undefined
  if (typeof record.msg !== 'string' || record.msg.trim().length === 0) return undefined
  const moduleName = typeof record.module === 'string' && record.module.trim().length > 0 ? record.module.trim() : undefined
  const eventName = typeof record.event === 'string' && record.event.trim().length > 0 ? record.event.trim() : undefined
  const sessionId = typeof record.sessionId === 'string' && record.sessionId.trim().length > 0 ? record.sessionId.trim() : undefined
  const data = typeof record.data === 'object' && record.data !== null && !Array.isArray(record.data)
    ? record.data as Record<string, unknown>
    : undefined
  let error: DesktopRendererLogEntry['error']
  if (typeof record.error === 'object' && record.error !== null && !Array.isArray(record.error)) {
    const errRec = record.error as Record<string, unknown>
    error = {
      ...typeof errRec.name === 'string' ? { name: errRec.name } : {},
      ...typeof errRec.message === 'string' ? { message: errRec.message } : {},
      ...typeof errRec.stack === 'string' ? { stack: errRec.stack } : {},
    }
  }
  return {
    level,
    ...moduleName === undefined ? {} : { module: moduleName },
    ...eventName === undefined ? {} : { event: eventName },
    msg: record.msg,
    ...sessionId === undefined ? {} : { sessionId },
    ...data === undefined ? {} : { data },
    ...error === undefined ? {} : { error },
  }
}

/**
 * Rolling JSONL logger for the Electron shell, sharing the 7-day / 200 MiB retention policy
 * and redactionVersion 2 rules with the Host diagnostics service.
 */
export class DesktopFileLogger {
  readonly logsDir: string
  private readonly writer: RollingJsonlWriter
  private readonly now: () => Date
  private readonly rendererRateLimitMax: number
  private readonly rendererRateLimitWindowMs: number
  private windowStartMs = 0
  private windowCount = 0
  private suppressedCount = 0

  /** @param options - Logs directory, retention limits, and renderer storm protection. */
  constructor(options: DesktopFileLoggerOptions) {
    this.logsDir = options.logsDir
    this.now = options.now ?? (() => new Date())
    this.rendererRateLimitMax = options.rendererRateLimitMax ?? DEFAULT_RENDERER_RATE_LIMIT_MAX
    this.rendererRateLimitWindowMs = options.rendererRateLimitWindowMs ?? DEFAULT_RENDERER_RATE_LIMIT_WINDOW_MS
    this.writer = new RollingJsonlWriter({
      dir: options.logsDir,
      defaultProcess: 'main',
      managedPrefixes: ['main', 'renderer'],
      ...options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes },
      ...options.maxTotalBytes === undefined ? {} : { maxTotalBytes: options.maxTotalBytes },
      ...options.retentionDays === undefined ? {} : { retentionDays: options.retentionDays },
      ...options.maxEntryChars === undefined ? {} : { maxEntryChars: options.maxEntryChars },
      now: this.now,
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

  /**
   * Persist one rate-limited renderer event received over Electron IPC into `renderer-YYYY-MM-DD.jsonl`.
   * @param entry - Validated renderer diagnostic record.
   * @returns Whether the event was accepted (false when throttled by storm protection).
   */
  logRendererEvent(entry: DesktopRendererLogEntry): boolean {
    const nowMs = this.now().getTime()
    if (nowMs - this.windowStartMs >= this.rendererRateLimitWindowMs) {
      if (this.suppressedCount > 0) {
        this.log({
          level: 'warn',
          process: 'renderer',
          module: 'diagnostics',
          event: 'renderer.log.throttled',
          msg: `Suppressed ${String(this.suppressedCount)} renderer diagnostic events in the previous window`,
          data: { suppressedCount: this.suppressedCount },
        })
        this.suppressedCount = 0
      }
      this.windowStartMs = nowMs
      this.windowCount = 0
    }
    if (this.windowCount >= this.rendererRateLimitMax) {
      this.suppressedCount += 1
      return false
    }
    this.windowCount += 1
    this.log({
      level: entry.level,
      process: 'renderer',
      module: entry.module ?? 'ui',
      ...entry.event === undefined ? {} : { event: entry.event },
      msg: entry.msg,
      ...entry.sessionId === undefined ? {} : { sessionId: entry.sessionId },
      ...entry.data === undefined ? {} : { data: entry.data },
      ...entry.error === undefined ? {} : { error: entry.error },
    })
    return true
  }

  /**
   * Write `<logsDir>/runtime-env.json` with mode `0o600` so Host bundle collection captures shell runtime facts.
   * @param info - Running Electron/App/Chrome/Node/Locale metadata.
   */
  writeRuntimeEnv(info: DesktopRuntimeEnvInfo): void {
    const payload = {
      updatedAt: formatLocalIso(this.now()),
      app: {
        name: info.appName,
        version: info.appVersion,
        dshVersion: info.dshVersion,
      },
      os: {
        platform: process.platform,
        release: release(),
        arch: process.arch,
      },
      runtime: {
        node: info.nodeVersion,
        electron: info.electronVersion,
        chrome: info.chromeVersion,
        locale: info.locale,
        pid: process.pid,
      },
    }
    try {
      mkdirSync(this.logsDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(this.logsDir, 'runtime-env.json'), `${JSON.stringify(payload, undefined, 2)}\n`, { mode: 0o600 })
    } catch (error) {
      console.error('dsh desktop: failed to write runtime-env.json', error)
    }
  }

  /**
   * Build an `electron-updater` logger adapter forwarding updater lifecycle messages into `main-*.jsonl`.
   * @returns Logger compatible with `autoUpdater.logger`.
   */
  createUpdaterLogger(): UpdaterLogger {
    const emit = (level: DiagnosticLogLevel, message: unknown): void => {
      const text = message instanceof Error ? message.message : String(message)
      this.log({
        level,
        process: 'main',
        module: 'update',
        event: `updater.${level}`,
        msg: text,
        ...message instanceof Error ? { error: message } : {},
      })
    }
    return {
      info: (message?: unknown) => { emit('info', message ?? '') },
      warn: (message?: unknown) => { emit('warn', message ?? '') },
      error: (message?: unknown) => { emit('error', message ?? '') },
      debug: (message: string) => { emit('debug', message) },
    }
  }

  /**
   * Attach structured diagnostics listeners to any Electron `WebContents` (main window or auxiliary windows).
   * Captures `console-message` (`warn` + `error`), `render-process-gone`, `unresponsive`, `did-fail-load`,
   * and `preload-error` into `renderer-*.jsonl`.
   * @param contents - Target Electron `WebContents`.
   * @param windowLabel - Stable identifier naming the owning window or view.
   * @param onConsoleError - Optional hook receiving formatted error-level lines (e.g. crash report tail).
   */
  attachWebContents(
    contents: WebContents | ObservableWebContents,
    windowLabel: string,
    onConsoleError?: (formatted: string) => void,
  ): void {
    const target = contents as WebContents
    target.on('console-message', (details) => {
      const level = details.level
      if (level !== 'error' && level !== 'warning') return
      const mappedLevel: DiagnosticLogLevel = level === 'error' ? 'error' : 'warn'
      const source = `${sanitizeUrlForLog(details.sourceId)}:${String(details.lineNumber)}`
      if (level === 'error') {
        onConsoleError?.(`${source} ${details.message}`)
      }
      this.log({
        level: mappedLevel,
        process: 'renderer',
        module: 'ui',
        event: 'renderer.console',
        msg: details.message,
        data: { window: windowLabel, sourceId: sanitizeUrlForLog(details.sourceId), lineNumber: details.lineNumber },
      })
    })
    target.on('render-process-gone', (_event: ElectronEvent, details) => {
      this.log({
        level: 'error',
        process: 'renderer',
        module: 'crash',
        event: 'renderer.process-gone',
        msg: `Renderer process gone (${windowLabel}): ${details.reason}`,
        data: { window: windowLabel, reason: details.reason, exitCode: details.exitCode },
      })
    })
    target.on('unresponsive', () => {
      this.log({
        level: 'warn',
        process: 'renderer',
        module: 'ui',
        event: 'renderer.unresponsive',
        msg: `Renderer became unresponsive (${windowLabel})`,
        data: { window: windowLabel },
      })
    })
    target.on('did-fail-load', (_event: ElectronEvent, code, description, validatedURL, isMainFrame) => {
      if (code === -3) return
      this.log({
        level: 'error',
        process: 'renderer',
        module: 'ui',
        event: 'renderer.did-fail-load',
        msg: `Renderer failed to load (${windowLabel}): ${String(code)} ${description}`,
        data: {
          window: windowLabel,
          code,
          description,
          url: sanitizeUrlForLog(validatedURL),
          isMainFrame,
        },
      })
    })
    target.on('preload-error', (_event: ElectronEvent, preloadPath, error) => {
      this.log({
        level: 'error',
        process: 'renderer',
        module: 'ui',
        event: 'renderer.preload-error',
        msg: `Renderer preload failed (${windowLabel}): ${error.message}`,
        data: { window: windowLabel, preloadPath },
        error,
      })
    })
  }

  /** Close open rolling log descriptors cleanly on application exit. */
  dispose(): void {
    this.writer.dispose()
  }
}
