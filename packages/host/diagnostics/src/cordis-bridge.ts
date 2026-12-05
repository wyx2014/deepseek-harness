/** Bridge between Cordis `ctx.logger` (INFO(1) < WARN(2)) and rate-limited Host `process.stderr` into JSONL records. */

import { Logger, LoggerLevel, type Context, type Exporter, type Message } from '@deepseek-ai/cordis'
import { formatLocalIso, maskSecrets } from './redaction.ts'
import type { DiagnosticLogInput } from './types.ts'

/** Shared symbol under which early Host bootstrap registers an already-open writer and exporter state. */
export const EARLY_HOST_LOGGER_SYMBOL = Symbol.for('dsh.hostDiagnostics.earlyLogger')
/** Numeric Cordis level ceiling for FileExporter (`warn` = 2 covers ERROR/INFO/WARN; `debug` = 3 adds DEBUG). */
export type CordisExporterLevel = 'warn' | 'debug'

/** Shared state attached to a Host `Context` when early logging initializes before plugin load. */
export interface EarlyHostLoggerAttachment {
  readonly logsDir: string
  readonly exportedSns: Set<number>
  readonly write: (input: DiagnosticLogInput) => void
  readonly reconfigure: (config: {
    readonly maxFileBytes: number
    readonly maxTotalBytes: number
    readonly retentionDays: number
    readonly maxEntryChars: number
    readonly loggerLevel: CordisExporterLevel
    readonly captureStderr: boolean
  }) => void
  readonly dispose: () => void
}

/**
 * Compute the Cordis numeric threshold required for `error`, `info`, `warn`, and optional `debug`.
 * @param level - Verbosity selector.
 * @returns Cordis `LoggerLevel` threshold.
 */
export const resolveCordisLoggerThreshold = (level: CordisExporterLevel = 'warn'): number =>
  (level === 'debug' ? LoggerLevel.DEBUG : LoggerLevel.WARN)

/**
 * Attach a Cordis `ctx.logger.exporter()` replaying `ctx.logger.buffer` deduplicated by sequence number.
 * @param ctx - Host Cordis context.
 * @param sink - Destination writer.
 * @param options - Threshold, max length, and shared deduplication set.
 * @returns Disposer removing the exporter.
 */
export function attachCordisFileExporter(
  ctx: Context,
  sink: (entry: DiagnosticLogInput) => void,
  options: { readonly level?: CordisExporterLevel; readonly maxLength?: number; readonly exportedSns?: Set<number> } = {},
): () => void {
  const [exportedSns, threshold] = [options.exportedSns ?? new Set<number>(), resolveCordisLoggerThreshold(options.level ?? 'warn')]
  const exporter: Exporter = {
    colors: false, maxLength: options.maxLength ?? 16_384, levels: { default: threshold },
    export: (m: Message) => {
      if (exportedSns.has(m.sn)) return
      exportedSns.add(m.sn)
      const error = m.args.find((arg): arg is Error => arg instanceof Error)
      sink({
        ts: formatLocalIso(new Date(m.ts)), level: m.type, process: 'host', module: m.name || 'runtime',
        event: 'cordis.logger', msg: Logger.format(exporter, m), ...error === undefined ? {} : { error },
      })
    },
  }
  for (const m of [...ctx.logger.buffer].sort((a, b) => a.sn - b.sn)) { if (m.level <= threshold) exporter.export(m) }
  const dispose = ctx.logger.exporter(exporter)
  return () => { void dispose() }
}

/**
 * Wrap a writable stream to capture redacted complete lines with per-source rate limiting (100/10s).
 * @param stream - Target stream (typically `process.stderr`).
 * @param onLine - Redacted line callback.
 * @param options - Rate limit window, clock, and omission callback.
 * @returns Disposer restoring the original `stream.write`.
 */
export function installStderrCapture(
  stream: Pick<NodeJS.WriteStream, 'write'>,
  onLine: (line: string) => void,
  options: {
    readonly maxLinesPerWindow?: number
    readonly windowMs?: number
    readonly now?: () => number
    readonly onOmitted?: (omittedCount: number) => void
  } = {},
): () => void {
  const [rawWrite, origWrite] = [stream.write, stream.write.bind(stream)]
  const [maxLines, windowMs, now] = [options.maxLinesPerWindow ?? 100, options.windowMs ?? 10_000, options.now ?? (() => Date.now())]
  let [buf, active, inside, winStart, winCount, omitted] = ['', true, false, now(), 0, 0]
  let timer: ReturnType<typeof setTimeout> | undefined
  const clear = (): void => { if (timer !== undefined) { clearTimeout(timer); timer = undefined } }
  const flushOmitted = (): void => {
    if (omitted <= 0) return
    const n = omitted; omitted = 0; inside = true
    try { if (options.onOmitted !== undefined) options.onOmitted(n); else onLine(`omitted ${String(n)} stderr lines`) }
    finally { inside = false }
  }
  const emit = (raw: string): void => {
    const trimmed = raw.replace(/\r$/u, '')
    if (trimmed.trim().length === 0) return
    const cur = now()
    if (cur - winStart >= windowMs) { clear(); flushOmitted(); winStart = cur; winCount = 0 }
    if (winCount >= maxLines) {
      omitted += 1
      if (timer === undefined) {
        const delay = Math.max(0, windowMs - (cur - winStart))
        timer = setTimeout(() => { timer = undefined; flushOmitted(); winStart = now(); winCount = 0 }, delay)
        timer.unref()
      }
      return
    }
    winCount += 1; inside = true
    try { onLine(maskSecrets(trimmed)) } finally { inside = false }
  }
  const wrappedWrite = (
    chunk: string | Uint8Array,
    encOrCb?: BufferEncoding | ((error?: Error | null) => void),
    cb?: (error?: Error | null) => void,
  ): boolean => {
    if (active && !inside) {
      buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof encOrCb === 'string' ? encOrCb : 'utf8')
      let nl = buf.indexOf('\n')
      while (nl >= 0) { emit(buf.slice(0, nl)); buf = buf.slice(nl + 1); nl = buf.indexOf('\n') }
      if (buf.length > 64 * 1024) { emit(buf); buf = '' }
    }
    if (typeof encOrCb === 'function') return origWrite(chunk, encOrCb)
    return encOrCb !== undefined ? origWrite(chunk, encOrCb, cb) : origWrite(chunk)
  }
  stream.write = wrappedWrite
  return () => {
    if (!active) return
    active = false; clear()
    if (buf.trim().length > 0) { emit(buf); buf = '' }
    flushOmitted()
    if (stream.write === wrappedWrite) stream.write = rawWrite
  }
}
