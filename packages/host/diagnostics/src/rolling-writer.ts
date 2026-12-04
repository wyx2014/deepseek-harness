/**
 * Rolling daily JSONL file writer with per-file size rotation, age-based retention,
 * aggregate byte ceiling pruning, and `0o600` file permissions.
 */

import {
  closeSync,
  chmodSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  formatLocalIso,
  localDateStamp,
  maskSecrets,
  redactStructuredValue,
  serializeError,
  truncateCodePoints,
} from './redaction.ts'
import {
  DEFAULT_MAX_ENTRY_CHARS,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TOTAL_LOG_BYTES,
  DEFAULT_RETENTION_DAYS,
  type DiagnosticLogEntry,
  type DiagnosticLogInput,
  type DiagnosticProcess,
} from './types.ts'

const MS_PER_DAY = 86_400_000
const PRUNE_INTERVAL_MS = 60_000
const MANAGED_LOG_PATTERN = /^([a-z0-9_-]+)-(\d{4}-\d{2}-\d{2})\.jsonl(?:\.(\d+))?$/u

/** Configuration accepted by {@link RollingJsonlWriter}. */
export interface RollingJsonlWriterOptions {
  /** Target directory where daily JSONL files are stored. */
  readonly dir: string
  /** Process lane stamped onto entries that omit `process` and used as default filename prefix. */
  readonly defaultProcess: DiagnosticProcess
  /** Managed filename prefixes eligible for retention and size pruning inside `dir`. */
  readonly managedPrefixes?: readonly string[]
  /** Single-file byte cap before rotating `<prefix>-YYYY-MM-DD.jsonl` to `.1`/`.2`. */
  readonly maxFileBytes?: number
  /** Aggregate byte cap across all managed log files in `dir`. */
  readonly maxTotalBytes?: number
  /** Maximum age in days for managed log files before deletion. */
  readonly retentionDays?: number
  /** Per-field UTF-16 code-point limit applied to strings in written entries. */
  readonly maxEntryChars?: number
  /** Optional clock for deterministic tests. */
  readonly now?: () => Date
}

interface OpenLaneHandle {
  dateStamp: string
  filePath: string
  fd: number
  bytes: number
}

interface ManagedLogFile {
  readonly name: string
  readonly path: string
  readonly prefix: string
  readonly dateStamp: string
  readonly rotation: number
  readonly size: number
  readonly mtimeMs: number
}

function parseManagedLogFile(
  dir: string,
  name: string,
  allowedPrefixes: ReadonlySet<string>,
): ManagedLogFile | undefined {
  const match = MANAGED_LOG_PATTERN.exec(name)
  if (match === null) return undefined
  const prefix = match[1] as string
  if (!allowedPrefixes.has(prefix)) return undefined
  const dateStamp = match[2] as string
  const rotation = match[3] === undefined ? 0 : Number.parseInt(match[3], 10)
  const path = join(dir, name)
  try {
    const info = statSync(path)
    if (!info.isFile()) return undefined
    return { name, path, prefix, dateStamp, rotation, size: info.size, mtimeMs: info.mtimeMs }
  } catch (_unreadableEntry) {
    /* v8 ignore next -- concurrent unlink during directory scan */
    return undefined
  }
}

function dateStampToEpochMs(dateStamp: string): number {
  const parsed = Date.parse(`${dateStamp}T00:00:00.000Z`)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Normalize a module label into lowercase kebab-case.
 * @param module - Raw module identifier provided by a caller or logger namespace.
 * @returns Normalized kebab-case module name, or `'unknown'` when empty.
 */
export function normalizeModuleName(module: string): string {
  const normalized = module
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, '-')
    .replaceAll(/^-+|-+$/gu, '')
  return normalized.length > 0 ? normalized : 'unknown'
}

/**
 * Normalize and redact one caller log record into its persisted JSONL structure.
 * @param input - Caller log input.
 * @param defaultProcess - Process lane used when `input.process` is omitted.
 * @param maxEntryChars - Per-field code-point limit.
 * @param now - Instant used when `input.ts` is omitted.
 * @returns Redacted canonical log entry ready for serialization.
 */
export function normalizeDiagnosticEntry(
  input: DiagnosticLogInput,
  defaultProcess: DiagnosticProcess,
  maxEntryChars: number = DEFAULT_MAX_ENTRY_CHARS,
  now: Date = new Date(),
): DiagnosticLogEntry {
  const redactedData = input.data === undefined
    ? undefined
    : redactStructuredValue(input.data, maxEntryChars) as Record<string, unknown>
  const redactedError = input.error === undefined ? undefined : serializeError(input.error, maxEntryChars)
  return {
    ts: input.ts ?? formatLocalIso(now),
    level: input.level,
    process: input.process ?? defaultProcess,
    module: normalizeModuleName(input.module),
    ...input.event === undefined ? {} : { event: truncateCodePoints(maskSecrets(input.event), 256) },
    msg: truncateCodePoints(maskSecrets(input.msg), maxEntryChars),
    ...input.sessionId === undefined ? {} : { sessionId: input.sessionId },
    ...input.turnId === undefined ? {} : { turnId: input.turnId },
    ...input.requestId === undefined ? {} : { requestId: input.requestId },
    ...input.traceId === undefined ? {} : { traceId: input.traceId },
    ...input.durationMs === undefined || !Number.isFinite(input.durationMs)
      ? {}
      : { durationMs: Math.max(0, Math.round(input.durationMs)) },
    ...redactedData === undefined ? {} : { data: redactedData },
    ...redactedError === undefined ? {} : { error: redactedError },
  }
}

/**
 * Synchronous, crash-resilient rolling JSONL writer managing one or more process lanes inside a directory.
 */
export class RollingJsonlWriter {
  /** Directory holding the managed rolling JSONL files. */
  readonly dir: string
  /** Single-file byte cap before daily rotation. */
  readonly maxFileBytes: number
  /** Aggregate byte ceiling across managed rolling files. */
  readonly maxTotalBytes: number
  /** Maximum age in calendar days retained before oldest files are deleted. */
  readonly retentionDays: number
  /** Per-string UTF-16 code-point cap applied before serialization. */
  readonly maxEntryChars: number
  private readonly defaultProcess: DiagnosticProcess
  private readonly managedPrefixes: ReadonlySet<string>
  private readonly now: () => Date
  private readonly handles = new Map<string, OpenLaneHandle>()
  private lastPruneAt = 0
  private closed = false
  private writeErrorReported = false

  /**
   * @param options - Storage directory, process lane defaults, rotation sizes, and retention limits.
   */
  constructor(options: RollingJsonlWriterOptions) {
    this.dir = options.dir
    this.defaultProcess = options.defaultProcess
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_LOG_BYTES
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS
    this.maxEntryChars = options.maxEntryChars ?? DEFAULT_MAX_ENTRY_CHARS
    this.managedPrefixes = new Set(options.managedPrefixes ?? [options.defaultProcess])
    this.now = options.now ?? (() => new Date())
    this.prune(true)
  }

  /**
   * Redact, format, and append one structured JSONL record to the lane matching `entry.process`.
   * Never throws on filesystem errors so diagnostics cannot disrupt application work.
   * @param input - Structured log record to persist.
   * @param lanePrefix - Optional filename prefix override; defaults to `input.process ?? defaultProcess`.
   */
  write(input: DiagnosticLogInput, lanePrefix?: string): void {
    if (this.closed) return
    const instant = this.now()
    const entry = normalizeDiagnosticEntry(input, this.defaultProcess, this.maxEntryChars, instant)
    const prefix = lanePrefix ?? entry.process
    const line = `${JSON.stringify(entry)}\n`
    const lineBytes = Buffer.byteLength(line, 'utf8')
    const dateStamp = localDateStamp(instant)
    try {
      const handle = this.ensureHandle(prefix, dateStamp)
      if (handle.bytes > 0 && handle.bytes + lineBytes > this.maxFileBytes) {
        this.rotate(prefix, dateStamp, handle)
        const rotatedHandle = this.ensureHandle(prefix, dateStamp)
        writeSync(rotatedHandle.fd, line, undefined, 'utf8')
        rotatedHandle.bytes += lineBytes
        this.prune(true)
        return
      }
      writeSync(handle.fd, line, undefined, 'utf8')
      handle.bytes += lineBytes
      if (instant.getTime() - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
        this.prune(false)
      }
    } catch (error) {
      if (!this.writeErrorReported) {
        this.writeErrorReported = true
        /* v8 ignore next -- Node fs errors are always Error instances */
        const detail = error instanceof Error ? error.message : String(error)
        process.stderr.write(`dsh diagnostics: failed to write log in ${this.dir}: ${detail}\n`)
      }
    }
  }

  /**
   * Enforce age (`retentionDays`) and aggregate size (`maxTotalBytes`) caps across managed JSONL files.
   * Unrelated files in the directory (such as crash reports or `runtime-env.json`) are never touched.
   * @param force - When true, bypasses the periodic throttle interval.
   */
  prune(force = true): void {
    const nowMs = this.now().getTime()
    if (!force && nowMs - this.lastPruneAt < PRUNE_INTERVAL_MS) return
    this.lastPruneAt = nowMs
    if (!existsSync(this.dir)) return
    let names: string[]
    try {
      names = readdirSync(this.dir)
    } catch (_unreadableDir) {
      return
    }
    const activePaths = new Set([...this.handles.values()].map(handle => handle.filePath))
    const files: ManagedLogFile[] = []
    for (const name of names) {
      const parsed = parseManagedLogFile(this.dir, name, this.managedPrefixes)
      if (parsed !== undefined) files.push(parsed)
    }
    const cutoffDayMs = dateStampToEpochMs(localDateStamp(new Date(nowMs - this.retentionDays * MS_PER_DAY)))
    const kept: ManagedLogFile[] = []
    for (const file of files) {
      const fileDayMs = dateStampToEpochMs(file.dateStamp)
      const expired = fileDayMs > 0
        ? fileDayMs < cutoffDayMs
        : nowMs - file.mtimeMs > this.retentionDays * MS_PER_DAY
      if (expired && !activePaths.has(file.path)) {
        this.safeUnlink(file.path)
      } else {
        kept.push(file)
      }
    }
    let totalBytes = kept.reduce((sum, file) => sum + file.size, 0)
    if (totalBytes <= this.maxTotalBytes) return
    // Oldest first: earlier calendar date, then higher rotation index (`.2` is older than `.1`, `.1` older than active `.jsonl`).
    kept.sort((left, right) => {
      if (left.dateStamp !== right.dateStamp) return left.dateStamp.localeCompare(right.dateStamp)
      if (left.rotation !== right.rotation) return right.rotation - left.rotation
      return left.mtimeMs - right.mtimeMs
    })
    for (const file of kept) {
      if (totalBytes <= this.maxTotalBytes) break
      if (activePaths.has(file.path)) continue
      /* v8 ignore else -- concurrent unlink race only */
      if (this.safeUnlink(file.path)) {
        totalBytes -= file.size
      }
    }
  }

  /** Close all open file descriptors so files can be renamed or deleted cleanly on shutdown. */
  dispose(): void {
    this.closed = true
    for (const handle of this.handles.values()) {
      try {
        closeSync(handle.fd)
      /* v8 ignore next 3 -- descriptor already closed only on concurrent OS error */
      } catch (_alreadyClosed) {
        // Descriptor already closed during error or prior rotation.
      }
    }
    this.handles.clear()
  }

  private ensureHandle(prefix: string, dateStamp: string): OpenLaneHandle {
    const existing = this.handles.get(prefix)
    if (existing !== undefined && existing.dateStamp === dateStamp && existsSync(existing.filePath)) {
      return existing
    }
    if (existing !== undefined) {
      try {
        closeSync(existing.fd)
      /* v8 ignore next 3 -- close failure before reopening for a new date */
      } catch (_closeFailed) {
        // Ignore close failure before reopening for a new date.
      }
      this.handles.delete(prefix)
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const filePath = join(this.dir, `${prefix}-${dateStamp}.jsonl`)
    const fd = openSync(filePath, 'a', 0o600)
    try {
      chmodSync(filePath, 0o600)
    /* v8 ignore next 3 -- POSIX mode bits unavailable on some filesystems */
    } catch (_chmodUnsupported) {
      // Best-effort permission normalization on filesystems without POSIX mode bits.
    }
    const bytes = statSync(filePath).size
    const handle: OpenLaneHandle = { dateStamp, filePath, fd, bytes }
    this.handles.set(prefix, handle)
    return handle
  }

  private rotate(prefix: string, dateStamp: string, handle: OpenLaneHandle): void {
    try {
      closeSync(handle.fd)
    /* v8 ignore next 3 -- close failure before rotating */
    } catch (_closeFailed) {
      // Ignore close failure before rotating.
    }
    this.handles.delete(prefix)
    const baseName = `${prefix}-${dateStamp}.jsonl`
    let existingRotations: number[] = []
    try {
      existingRotations = readdirSync(this.dir)
        .filter(name => name.startsWith(`${baseName}.`))
        .map(name => Number.parseInt(name.slice(baseName.length + 1), 10))
        .filter(index => Number.isSafeInteger(index) && index >= 1)
        .sort((left, right) => right - left)
    } catch (_readdirFailed) {
      /* v8 ignore next -- directory vanished between write and rotate */
      existingRotations = []
    }
    for (const index of existingRotations) {
      const from = join(this.dir, `${baseName}.${String(index)}`)
      const to = join(this.dir, `${baseName}.${String(index + 1)}`)
      try {
        renameSync(from, to)
      } catch (_renameFailed) {
        /* v8 ignore next -- rotated file vanished concurrently */
        // Continue shifting remaining rotations if one file vanished concurrently.
      }
    }
    renameSync(join(this.dir, baseName), join(this.dir, `${baseName}.1`))
  }

  private safeUnlink(path: string): boolean {
    try {
      unlinkSync(path)
      return true
    } catch (_unlinkFailed) {
      /* v8 ignore next -- file vanished concurrently */
      return false
    }
  }
}
