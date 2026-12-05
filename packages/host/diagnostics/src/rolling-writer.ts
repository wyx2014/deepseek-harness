/** Rolling daily JSONL file writer with rotation, age/size retention, live reconfigure, and `0o600` permissions. */

import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { formatLocalIso, localDateStamp, maskSecrets, redactStructuredValue, serializeError, truncateCodePoints } from './redaction.ts'
import { DIAG_DEFAULTS, type DiagnosticLogEntry, type DiagnosticLogInput, type DiagnosticProcess } from './types.ts'

const [MS_PER_DAY, PRUNE_INTERVAL_MS] = [86_400_000, 60_000]
const MANAGED_RE = /^([a-z0-9_-]+)-(\d{4}-\d{2}-\d{2})\.jsonl(?:\.(\d+))?$/u

/** Configuration accepted by {@link RollingJsonlWriter}. */
export interface RollingJsonlWriterOptions {
  readonly dir: string
  readonly defaultProcess: DiagnosticProcess
  readonly managedPrefixes?: readonly string[]
  readonly maxFileBytes?: number
  readonly maxTotalBytes?: number
  readonly retentionDays?: number
  readonly maxEntryChars?: number
  readonly now?: () => Date
}

interface OpenHandle { dateStamp: string; filePath: string; fd: number; ino: number; bytes: number }
interface ManagedFile { readonly path: string; readonly stamp: string; readonly rot: number; readonly size: number; readonly mtime: number }
const dateStampMs = (s: string): number => { const p = Date.parse(`${s}T00:00:00.000Z`); return Number.isFinite(p) ? p : 0 }

/**
 * Normalize a module label into lowercase kebab-case.
 * @param module - Raw module identifier.
 * @returns Kebab-case name or `'unknown'`.
 */
export function normalizeModuleName(module: string): string {
  const out = module.trim().toLowerCase().replaceAll(/[^a-z0-9]+/gu, '-').replaceAll(/^-+|-+$/gu, '')
  return out.length > 0 ? out : 'unknown'
}

/**
 * Normalize and redact one caller log record into its persisted JSONL structure.
 * @param input - Structured log input.
 * @param defaultProcess - Default process lane.
 * @param maxEntryChars - Per-field string cap.
 * @param now - Instant used when `input.ts` is omitted.
 * @returns Canonical persisted log entry.
 */
export function normalizeDiagnosticEntry(
  input: DiagnosticLogInput,
  defaultProcess: DiagnosticProcess,
  maxEntryChars: number = DIAG_DEFAULTS.maxEntryChars,
  now = new Date(),
): DiagnosticLogEntry {
  const dur = input.durationMs !== undefined && Number.isFinite(input.durationMs) ? Math.max(0, Math.round(input.durationMs)) : undefined
  return {
    ts: input.ts ?? formatLocalIso(now), level: input.level, process: input.process ?? defaultProcess,
    module: normalizeModuleName(input.module), msg: truncateCodePoints(maskSecrets(input.msg), maxEntryChars),
    ...input.event === undefined ? {} : { event: truncateCodePoints(maskSecrets(input.event), 256) },
    ...input.sessionId === undefined ? {} : { sessionId: input.sessionId },
    ...input.turnId === undefined ? {} : { turnId: input.turnId },
    ...input.requestId === undefined ? {} : { requestId: input.requestId },
    ...input.traceId === undefined ? {} : { traceId: input.traceId },
    ...dur === undefined ? {} : { durationMs: dur },
    ...input.data === undefined ? {} : { data: redactStructuredValue(input.data, maxEntryChars) as Record<string, unknown> },
    ...input.error === undefined ? {} : { error: serializeError(input.error, maxEntryChars) },
  }
}

/** Synchronous, crash-resilient rolling JSONL writer managing one or more process lanes inside a directory. */
export class RollingJsonlWriter {
  /** Directory holding managed rolling JSONL files. */
  readonly dir: string
  private maxFileBytes: number
  private maxTotalBytes: number
  private retentionDays: number
  private maxEntryChars: number
  private readonly defaultProcess: DiagnosticProcess
  private readonly managedPrefixes: ReadonlySet<string>
  private readonly now: () => Date
  private readonly handles = new Map<string, OpenHandle>()
  private lastPruneAt = 0
  private closed = false
  private writeErrorReported = false

  /** @param options - Storage directory, lane defaults, rotation sizes, and retention limits. */
  constructor(options: RollingJsonlWriterOptions) {
    this.dir = options.dir; this.defaultProcess = options.defaultProcess
    this.maxFileBytes = options.maxFileBytes ?? DIAG_DEFAULTS.maxFileBytes
    this.maxTotalBytes = options.maxTotalBytes ?? DIAG_DEFAULTS.maxTotalLogBytes
    this.retentionDays = options.retentionDays ?? DIAG_DEFAULTS.retentionDays
    this.maxEntryChars = options.maxEntryChars ?? DIAG_DEFAULTS.maxEntryChars
    this.managedPrefixes = new Set(options.managedPrefixes ?? [options.defaultProcess])
    this.now = options.now ?? (() => new Date())
    this.prune(true)
  }

  /**
   * Update rotation, retention, aggregate size, and string-length limits in place and prune immediately.
   * @param options - Partial limit overrides.
   */
  reconfigure(options: Pick<RollingJsonlWriterOptions, 'maxFileBytes' | 'maxTotalBytes' | 'retentionDays' | 'maxEntryChars'>): void {
    if (options.maxFileBytes !== undefined) this.maxFileBytes = options.maxFileBytes
    if (options.maxTotalBytes !== undefined) this.maxTotalBytes = options.maxTotalBytes
    if (options.retentionDays !== undefined) this.retentionDays = options.retentionDays
    if (options.maxEntryChars !== undefined) this.maxEntryChars = options.maxEntryChars
    this.prune(true)
  }

  /**
   * Redact, format, and append one structured JSONL record.
   * @param input - Structured log input.
   * @param lanePrefix - Optional filename prefix override.
   */
  write(input: DiagnosticLogInput, lanePrefix?: string): void {
    if (this.closed) return
    const instant = this.now()
    const entry = normalizeDiagnosticEntry(input, this.defaultProcess, this.maxEntryChars, instant)
    const [prefix, line, dateStamp] = [lanePrefix ?? entry.process, `${JSON.stringify(entry)}\n`, localDateStamp(instant)]
    const lineBytes = Buffer.byteLength(line, 'utf8')
    try {
      let handle = this.ensureHandle(prefix, dateStamp)
      const rotated = handle.bytes > 0 && handle.bytes + lineBytes > this.maxFileBytes
      if (rotated) { this.rotate(prefix, dateStamp, handle); handle = this.ensureHandle(prefix, dateStamp) }
      writeSync(handle.fd, line, undefined, 'utf8')
      handle.bytes += lineBytes
      if (rotated) this.prune(true)
      else if (instant.getTime() - this.lastPruneAt >= PRUNE_INTERVAL_MS) this.prune(false)
    } catch (error) {
      if (!this.writeErrorReported) {
        this.writeErrorReported = true
        /* v8 ignore next -- Node fs errors are always Error instances */
        const reason = error instanceof Error ? error.message : String(error)
        process.stderr.write(`dsh diagnostics: failed to write log in ${this.dir}: ${reason}\n`)
      }
    }
  }

  /**
   * Enforce age (`retentionDays`) and aggregate size (`maxTotalBytes`) caps across managed JSONL files.
   * @param force - Bypass the prune throttle interval.
   */
  prune(force = true): void {
    const nowMs = this.now().getTime()
    if (!force && nowMs - this.lastPruneAt < PRUNE_INTERVAL_MS) return
    this.lastPruneAt = nowMs
    if (!existsSync(this.dir)) return
    let names: string[]
    try { names = readdirSync(this.dir) } catch (_unreadableDir) { return }
    const active = new Set([...this.handles.values()].map(h => h.filePath))
    const cutoffMs = dateStampMs(localDateStamp(new Date(nowMs - this.retentionDays * MS_PER_DAY)))
    const kept: ManagedFile[] = []
    for (const name of names) {
      const m = MANAGED_RE.exec(name)
      if (m === null || !this.managedPrefixes.has(m[1] as string)) continue
      const path = join(this.dir, name)
      let info: ReturnType<typeof statSync>
      try { info = statSync(path) } catch (_vanished) { /* v8 ignore next */ continue }
      if (!info.isFile()) continue
      const stamp = m[2] as string
      const dayMs = dateStampMs(stamp)
      const expired = dayMs > 0 ? dayMs < cutoffMs : nowMs - info.mtimeMs > this.retentionDays * MS_PER_DAY
      if (expired && !active.has(path)) this.safeUnlink(path)
      else kept.push({ path, stamp, rot: m[3] === undefined ? 0 : Number.parseInt(m[3], 10), size: info.size, mtime: info.mtimeMs })
    }
    let total = kept.reduce((sum, f) => sum + f.size, 0)
    if (total <= this.maxTotalBytes) return
    kept.sort((a, b) => a.stamp.localeCompare(b.stamp) || b.rot - a.rot || a.mtime - b.mtime)
    for (const f of kept) {
      if (total <= this.maxTotalBytes) break
      if (!active.has(f.path) && this.safeUnlink(f.path)) total -= f.size
    }
  }

  /** Close all open file descriptors cleanly on shutdown. */
  dispose(): void {
    this.closed = true
    for (const h of this.handles.values()) { try { closeSync(h.fd) } catch (_closed) { /* v8 ignore next */ } }
    this.handles.clear()
  }

  private ensureHandle(prefix: string, dateStamp: string): OpenHandle {
    const cur = this.handles.get(prefix)
    if (cur !== undefined && cur.dateStamp === dateStamp) {
      try { if (statSync(cur.filePath).ino === cur.ino) return cur } catch (_rotatedOrDeleted) { /* reopen */ }
    }
    if (cur !== undefined) { try { closeSync(cur.fd) } catch (_closeFailed) { /* v8 ignore next */ }; this.handles.delete(prefix) }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const filePath = join(this.dir, `${prefix}-${dateStamp}.jsonl`)
    const fd = openSync(filePath, 'a', 0o600)
    try { chmodSync(filePath, 0o600) } catch (_chmodUnsupported) { /* v8 ignore next */ }
    const info = statSync(filePath)
    const handle: OpenHandle = { dateStamp, filePath, fd, ino: info.ino, bytes: info.size }
    this.handles.set(prefix, handle); return handle
  }

  private rotate(prefix: string, dateStamp: string, handle: OpenHandle): void {
    try { closeSync(handle.fd) } catch (_closeFailed) { /* v8 ignore next */ }
    this.handles.delete(prefix)
    const base = `${prefix}-${dateStamp}.jsonl`
    let rots: number[] = []
    try {
      rots = readdirSync(this.dir).filter(n => n.startsWith(`${base}.`)).map(n => Number.parseInt(n.slice(base.length + 1), 10))
        .filter(i => Number.isSafeInteger(i) && i >= 1).sort((a, b) => b - a)
    } catch (_readdirFailed) { /* v8 ignore next */ rots = [] }
    for (const i of rots) { try { renameSync(join(this.dir, `${base}.${String(i)}`), join(this.dir, `${base}.${String(i + 1)}`)) } catch (_e) { /* v8 ignore next */ } }
    renameSync(join(this.dir, base), join(this.dir, `${base}.1`))
  }

  private safeUnlink(path: string): boolean {
    try { unlinkSync(path); return true } catch (_unlinkFailed) { /* v8 ignore next */ return false }
  }
}
