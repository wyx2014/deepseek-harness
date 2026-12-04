/**
 * Bridge between Cordis `ctx.logger` (including its `INFO(1) < WARN(2)` level ordering),
 * pre-boot startup log buffers, and Host `process.stderr` into structured JSONL records.
 */

import { Logger, LoggerLevel, type Context, type Exporter, type Message } from '@deepseek-ai/cordis'
import { formatLocalIso, maskSecrets } from './redaction.ts'
import type { DiagnosticLogInput, DiagnosticLogLevel } from './types.ts'

/** Shared symbol under which `app-boot` attaches pre-plugin startup messages on `Context`. */
export const BOOT_LOG_BUFFER_SYMBOL = Symbol.for('dsh.appBoot.startupLogBuffer')

/** Shared symbol under which early Host bootstrap registers an already-open writer and exporter state. */
export const EARLY_HOST_LOGGER_SYMBOL = Symbol.for('dsh.hostDiagnostics.earlyLogger')

/** Minimum fields retained in a Cordis pre-startup log buffer entry. */
export interface BufferedCordisMessage {
  readonly sn: number
  readonly ts: number
  readonly name: string
  readonly type: DiagnosticLogLevel
  readonly level: number
  readonly args: readonly unknown[]
}

/** Shared state attached to a Host `Context` when early logging initializes before plugin load. */
export interface EarlyHostLoggerAttachment {
  readonly logsDir: string
  readonly exportedSns: Set<number>
  readonly write: (input: DiagnosticLogInput) => void
  readonly dispose: () => void
}

/** Numeric Cordis level ceiling for FileExporter (`warn` = 2 covers ERROR/INFO/WARN; `debug` = 3 adds DEBUG). */
export type CordisExporterLevel = 'warn' | 'debug'

/**
 * Compute the Cordis numeric threshold required to capture `error`, `info`, `warn`, and optionally `debug`.
 * Cordis defines `ERROR = 0`, `INFO = 1`, `WARN = 2`, `DEBUG = 3`, so `WARN (2)` is the minimum
 * threshold that prevents `warn` records from being dropped.
 * @param level - Configured verbosity selector (`warn` or `debug`).
 * @returns Cordis numeric threshold for `exporter.levels.default`.
 */
export function resolveCordisLoggerThreshold(level: CordisExporterLevel = 'warn'): number {
  return level === 'debug' ? LoggerLevel.DEBUG : LoggerLevel.WARN
}

function firstErrorInArgs(args: readonly unknown[]): unknown {
  for (const arg of args) {
    if (arg instanceof Error) return arg
  }
  return undefined
}

/**
 * Convert one Cordis `Message` into a structured diagnostic record for `process: 'host'`.
 * @param exporter - Exporter context passed to `Logger.format()`.
 * @param message - Cordis log record.
 * @returns Structured diagnostic input ready for rolling JSONL persistence.
 */
export function cordisMessageToDiagnosticInput(exporter: Exporter, message: Message): DiagnosticLogInput {
  const formatted = Logger.format(exporter, message)
  const error = firstErrorInArgs(message.args)
  return {
    ts: formatLocalIso(new Date(message.ts)),
    level: message.type,
    process: 'host',
    module: message.name || 'cordis',
    event: 'cordis.logger',
    msg: formatted,
    ...error === undefined ? {} : { error },
  }
}

/**
 * Attach a structured Cordis `ctx.logger.exporter()` covering `ERROR(0)`, `INFO(1)`, `WARN(2)`
 * (and `DEBUG(3)` when configured), replaying both `ctx.logger.buffer` and any `app-boot`
 * pre-startup warning buffer without duplicating messages by sequence number.
 * @param ctx - Host Cordis context whose `logger` receives the exporter.
 * @param sink - Callback writing each normalized record.
 * @param options - Exporter verbosity and shared deduplication sequence set.
 * @returns Disposer removing the Cordis exporter.
 */
export function attachCordisFileExporter(
  ctx: Context,
  sink: (entry: DiagnosticLogInput) => void,
  options: {
    readonly level?: CordisExporterLevel
    readonly maxLength?: number
    readonly exportedSns?: Set<number>
  } = {},
): () => void {
  const exportedSns = options.exportedSns ?? new Set<number>()
  const threshold = resolveCordisLoggerThreshold(options.level ?? 'warn')
  const exporter: Exporter = {
    colors: false,
    maxLength: options.maxLength ?? 16_384,
    levels: { default: threshold },
    export: (message: Message) => {
      if (exportedSns.has(message.sn)) return
      exportedSns.add(message.sn)
      sink(cordisMessageToDiagnosticInput(exporter, message))
    },
  }

  // Replay messages recorded before this exporter mounted (both Cordis's built-in buffer and app-boot's warn buffer).
  const preboot: Message[] = [...ctx.logger.buffer]
  const bootRecords: unknown = Reflect.get(ctx, BOOT_LOG_BUFFER_SYMBOL)
  if (Array.isArray(bootRecords)) {
    for (const candidate of bootRecords) {
      if (typeof candidate === 'object' && candidate !== null
        && typeof Reflect.get(candidate, 'sn') === 'number'
        && typeof Reflect.get(candidate, 'ts') === 'number'
        && typeof Reflect.get(candidate, 'type') === 'string'
        && typeof Reflect.get(candidate, 'level') === 'number'
        && Array.isArray(Reflect.get(candidate, 'args'))) {
        const record = candidate as BufferedCordisMessage
        if (record.level <= threshold) {
          preboot.push({
            sn: record.sn,
            ts: record.ts,
            name: typeof record.name === 'string' ? record.name : 'boot',
            type: record.type,
            level: record.level,
            args: [...record.args],
          })
        }
      }
    }
  }
  preboot.sort((left, right) => left.sn - right.sn)
  for (const message of preboot) {
    if (message.level <= threshold) exporter.export(message)
  }

  const dispose = ctx.logger.exporter(exporter)
  return () => {
    void dispose()
  }
}

const MAX_STDERR_LINE_BUFFER_CHARS = 64 * 1024

/**
 * Wrap a writable stream (typically `process.stderr`) so complete lines are captured as
 * redacted structured `warn` entries while preserving original stream delivery and return values.
 * @param stream - Target stream whose `write` method is intercepted.
 * @param onLine - Callback invoked for each non-empty line.
 * @returns Disposer that flushes any trailing buffered fragment and restores the original `write`.
 */
export function installStderrCapture(
  stream: Pick<NodeJS.WriteStream, 'write'>,
  onLine: (line: string) => void,
): () => void {
  const rawWrite = stream.write
  const originalWrite = rawWrite.bind(stream)
  let buffer = ''
  let active = true
  let insideCapture = false

  const emitLine = (raw: string): void => {
    const trimmed = raw.replace(/\r$/u, '')
    if (trimmed.trim().length === 0) return
    insideCapture = true
    try {
      onLine(maskSecrets(trimmed))
    } finally {
      insideCapture = false
    }
  }

  const wrappedWrite = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean => {
    if (active && !insideCapture) {
      const encoding = typeof encodingOrCallback === 'string' ? encodingOrCallback : 'utf8'
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(encoding)
      buffer += text
      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex >= 0) {
        emitLine(buffer.slice(0, newlineIndex))
        buffer = buffer.slice(newlineIndex + 1)
        newlineIndex = buffer.indexOf('\n')
      }
      if (buffer.length > MAX_STDERR_LINE_BUFFER_CHARS) {
        emitLine(buffer)
        buffer = ''
      }
    }
    if (typeof encodingOrCallback === 'function') {
      return originalWrite(chunk, encodingOrCallback)
    }
    if (encodingOrCallback !== undefined) {
      return originalWrite(chunk, encodingOrCallback, callback)
    }
    return originalWrite(chunk)
  }

  stream.write = wrappedWrite
  return () => {
    if (!active) return
    active = false
    if (buffer.trim().length > 0) {
      emitLine(buffer)
      buffer = ''
    }
    if (stream.write === wrappedWrite) {
      stream.write = rawWrite
    }
  }
}
