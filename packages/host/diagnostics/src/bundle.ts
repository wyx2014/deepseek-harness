/**
 * Schema v2 diagnostic ZIP bundle collector with strict P0 > P1 > P2 priority quotas,
 * streaming ZIP output to `$DSH_HOME/tmp/diagnostics/`, SHA-256 verification, and
 * full session + subagent redaction (excluding binary media).
 */

import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { chmod, mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { cpus, freemem, platform, release, totalmem, arch } from 'node:os'
import { deflateSync, Zip, ZipDeflate } from 'fflate'
import { FiberState, type Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionHeader, SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import { sessionFormatLogFilename } from '@deepseek-ai/dsh-session-format'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { SessionLineageNode } from '@deepseek-ai/dsh-session-query'
import { formatLocalIso, maskSecrets, redactStructuredValue, truncateCodePoints } from './redaction.ts'
import {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TMP_TTL_MS,
  DEFAULT_WINDOW_HOURS,
  DIAGNOSTICS_SCHEMA_VERSION,
  REDACTION_VERSION,
  type DiagnosticLogEntry,
  type DiagnosticLogLevel,
  type DiagnosticLogSource,
  type DiagnosticProcess,
  type DiagnosticsBundleOptions,
  type DiagnosticsBundleProfile,
  type DiagnosticsBundleResult,
  type DiagnosticsEnvironmentContributor,
  type DiagnosticsManifest,
  type DiagnosticsManifestFile,
  type DiagnosticsTopError,
} from './types.ts'

const PROCESSES: readonly DiagnosticProcess[] = ['main', 'host', 'renderer', 'mcp']
const TOP_LEVEL_ENV_SECTIONS = new Set(['app', 'os', 'runtime', 'network', 'model', 'mcp', 'plugins', 'tpcowork'])
const CRASH_LOG_PATTERN = /^crash-.*\.log$/u
const STARTUP_LOG_PATTERN = /^startup-.*\.log$/u
const DIAG_ZIP_PATTERN = /^diag-[0-9a-f-]+\.zip$/iu
const MAX_CRASH_FILE_BYTES = 512 * 1024
const MAX_PNPM_FILE_BYTES = 512 * 1024
const MAX_TOP_ERRORS = 20
const ZIP_COMPRESSION_LEVEL = 6
const ZIP_ENTRY_FRAMING_BYTES = 128
const ZIP_EOCD_BYTES = 64
const MANIFEST_RESERVE_BYTES = 32 * 1024
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 86_400_000

const SESSION_LOG_FILENAME = sessionFormatLogFilename(4)

/** Tracked live MCP server state recorded from `mcp/connection-status` events. */
export interface TrackedMcpServerState {
  readonly name: string
  readonly transport?: 'http' | 'stdio'
  readonly state: string
  readonly toolCount: number
  readonly lastError: string | null
}

/** Resolved collector dependencies and paths supplied by `DiagnosticsService`. */
export interface BundleCollectorContext {
  readonly ctx: Context
  readonly logsDir: string
  readonly tmpDir: string
  readonly desktopLogsDir?: string
  readonly profileDir?: string
  readonly maxCrashFiles: number
  readonly maxPnpmLogFiles: number
  readonly tmpTtlMs: number
  readonly contributors: ReadonlyMap<string, DiagnosticsEnvironmentContributor>
  readonly logSources: ReadonlyMap<string, DiagnosticLogSource>
  readonly mcpServers: ReadonlyMap<string, TrackedMcpServerState>
  readonly now?: () => Date
}

interface ParsedLogLine {
  readonly process: DiagnosticProcess
  readonly level: DiagnosticLogLevel
  readonly module: string
  readonly event?: string
  readonly msg: string
  readonly ts: string
  readonly tsMs: number
  readonly sessionId?: string
  readonly requestId?: string
  readonly rawLine: string
  readonly seq: number
}

interface ArchiveEntry {
  readonly path: string
  readonly bytes: Uint8Array
  readonly lines?: number
  readonly truncated: boolean
}

function safeSegment(value: string): string {
  const sanitized = value.replaceAll(/[^A-Za-z0-9_-]/gu, '_')
  return sanitized.length > 0 ? sanitized : 'unknown'
}

function estimateCompressedEntryBytes(entry: { readonly path: string; readonly bytes: Uint8Array }): number {
  const compressed = deflateSync(entry.bytes, { level: ZIP_COMPRESSION_LEVEL })
  return compressed.byteLength + Buffer.byteLength(entry.path, 'utf8') * 2 + ZIP_ENTRY_FRAMING_BYTES
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepMergeRecord(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...target }
  for (const [key, value] of Object.entries(source)) {
    const existing = result[key]
    if (isPlainRecord(existing) && isPlainRecord(value)) {
      result[key] = deepMergeRecord(existing, value)
    } else {
      result[key] = value
    }
  }
  return result
}

function parseJsonlLine(
  raw: string,
  fallbackProcess: DiagnosticProcess,
  fallbackTsMs: number,
  seq: number,
): ParsedLogLine | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const maskedRaw = maskSecrets(trimmed)
  try {
    const parsed: unknown = JSON.parse(maskedRaw)
    if (isPlainRecord(parsed) && typeof parsed.msg === 'string' && typeof parsed.level === 'string') {
      const level = (parsed.level === 'debug' || parsed.level === 'info' || parsed.level === 'warn' || parsed.level === 'error')
        ? parsed.level
        : 'info'
      const proc = (parsed.process === 'main' || parsed.process === 'host' || parsed.process === 'renderer' || parsed.process === 'mcp')
        ? parsed.process
        : fallbackProcess
      const ts = typeof parsed.ts === 'string' ? parsed.ts : formatLocalIso(new Date(fallbackTsMs))
      const parsedMs = Date.parse(ts)
      const tsMs = Number.isFinite(parsedMs) ? parsedMs : fallbackTsMs
      const moduleName = typeof parsed.module === 'string' && parsed.module.length > 0 ? parsed.module : 'unknown'
      const event = typeof parsed.event === 'string' ? parsed.event : undefined
      const sessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined
      const requestId = typeof parsed.requestId === 'string' ? parsed.requestId : undefined
      return {
        process: proc,
        level,
        module: moduleName,
        ...event === undefined ? {} : { event },
        msg: parsed.msg,
        ts,
        tsMs,
        ...sessionId === undefined ? {} : { sessionId },
        ...requestId === undefined ? {} : { requestId },
        rawLine: maskedRaw,
        seq,
      }
    }
  } catch (_nonJsonLine) {
    // Non-JSON lines are wrapped into a synthetic structured record so diagnostics keep raw lines readable.
  }
  const ts = formatLocalIso(new Date(fallbackTsMs))
  const synthetic: DiagnosticLogEntry = {
    ts,
    level: 'info',
    process: fallbackProcess,
    module: 'raw',
    msg: truncateCodePoints(maskedRaw, 16_384),
  }
  return {
    process: fallbackProcess,
    level: 'info',
    module: 'raw',
    msg: synthetic.msg,
    ts,
    tsMs: fallbackTsMs,
    rawLine: JSON.stringify(synthetic),
    seq,
  }
}

interface CandidateLogFile {
  readonly path: string
  readonly name: string
  readonly process: DiagnosticProcess
  readonly mtimeMs: number
}

async function listMatchingFiles(
  dir: string,
  pattern: RegExp,
  maxAgeMs?: number,
  nowMs?: number,
): Promise<Array<{ readonly path: string; readonly name: string; readonly mtimeMs: number; readonly size: number }>> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (_missingDir) {
    return []
  }
  const results: Array<{ readonly path: string; readonly name: string; readonly mtimeMs: number; readonly size: number }> = []
  for (const name of names) {
    if (!pattern.test(name)) continue
    const filePath = join(dir, name)
    try {
      const info = await stat(filePath)
      if (!info.isFile()) continue
      if (maxAgeMs !== undefined && nowMs !== undefined && info.mtimeMs < nowMs - maxAgeMs) continue
      results.push({ path: filePath, name, mtimeMs: info.mtimeMs, size: info.size })
    /* v8 ignore next 3 -- file vanished concurrently during directory scan */
    } catch (_statFailed) {
      // Skip files that disappeared concurrently during scan.
    }
  }
  return results
}

function sortLogFilesChronologically(files: CandidateLogFile[]): CandidateLogFile[] {
  return [...files].sort((left, right) => {
    const leftMatch = /-(\d{4}-\d{2}-\d{2})\.jsonl(?:\.(\d+))?$/u.exec(left.name)
    const rightMatch = /-(\d{4}-\d{2}-\d{2})\.jsonl(?:\.(\d+))?$/u.exec(right.name)
    if (leftMatch !== null && rightMatch !== null) {
      const leftDate = leftMatch[1] as string
      const rightDate = rightMatch[1] as string
      if (leftDate !== rightDate) return leftDate.localeCompare(rightDate)
      const leftRot = leftMatch[2] === undefined ? 0 : Number.parseInt(leftMatch[2], 10)
      const rightRot = rightMatch[2] === undefined ? 0 : Number.parseInt(rightMatch[2], 10)
      if (leftRot !== rightRot) return rightRot - leftRot
    }
    return left.mtimeMs - right.mtimeMs
  })
}

/**
 * Remove stale `diag-*.zip` temporary bundles older than `ttlMs` from `tmpDir`.
 * @param tmpDir - Directory holding temporary diagnostic ZIP files.
 * @param ttlMs - Maximum allowed age in milliseconds.
 * @param nowMs - Current epoch time in milliseconds.
 */
export async function pruneStaleDiagnosticBundles(
  tmpDir: string,
  ttlMs: number = DEFAULT_TMP_TTL_MS,
  nowMs: number = Date.now(),
): Promise<void> {
  const files = await listMatchingFiles(tmpDir, DIAG_ZIP_PATTERN)
  for (const file of files) {
    if (nowMs - file.mtimeMs >= ttlMs) {
      try {
        await unlink(file.path)
      /* v8 ignore next 3 -- concurrent cleanup race */
      } catch (_unlinkFailed) {
        // Ignore concurrent cleanup.
      }
    }
  }
}

async function readDesktopRuntimeEnv(desktopLogsDir: string | undefined): Promise<Record<string, unknown> | undefined> {
  if (desktopLogsDir === undefined || desktopLogsDir.length === 0) return undefined
  try {
    const raw = await readFile(join(desktopLogsDir, 'runtime-env.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isPlainRecord(parsed) ? redactStructuredValue(parsed) as Record<string, unknown> : undefined
  } catch (_unreadableRuntimeEnv) {
    return undefined
  }
}

function readNetworkEnvironment(): Record<string, unknown> {
  const httpProxy = (process.env.HTTP_PROXY ?? process.env.http_proxy ?? '').trim()
  const httpsProxy = (process.env.HTTPS_PROXY ?? process.env.https_proxy ?? '').trim()
  const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? '').trim()
  const extraCaCerts = (process.env.NODE_EXTRA_CA_CERTS ?? '').trim()
  return {
    httpProxy: httpProxy.length > 0 ? 'configured' : 'none',
    httpsProxy: httpsProxy.length > 0 ? 'configured' : 'none',
    noProxy,
    extraCaCerts: extraCaCerts.length > 0 ? 'configured' : 'none',
  }
}

function readPluginStatus(ctx: Context): { loaded: string[]; failed: string[] } {
  const loaded: string[] = []
  const failed: string[] = []
  const loader = ctx.get('loader')
  if (loader === undefined) return { loaded, failed }
  for (const entry of loader.entries()) {
    try {
      if (entry.disabled) continue
    } catch (_disabledGetterThrew) {
      failed.push(`${entry.options.id} (${entry.options.name})`)
      continue
    }
    const label = `${entry.options.id} (${entry.options.name})`
    if (entry.fiber !== undefined && entry.fiber.state === FiberState.ACTIVE) {
      loaded.push(label)
    } else {
      failed.push(label)
    }
  }
  loaded.sort()
  failed.sort()
  return { loaded, failed }
}

function readDefaultModelInfo(ctx: Context): Record<string, unknown> {
  const defaultModel = ctx.get('agentDefaultModel')
  const selection = defaultModel?.currentSelection()
  return {
    provider: selection?.provider ?? '',
    defaultModel: selection?.model ?? '',
    activeModel: selection?.model ?? '',
    fallbackActive: false,
    fallbackRevision: 0,
    quotaStatus: 'unknown',
  }
}

async function buildEnvironmentSnapshot(
  collector: BundleCollectorContext,
  omitted: string[],
): Promise<Record<string, unknown>> {
  const runtimeEnv = await readDesktopRuntimeEnv(collector.desktopLogsDir)
  const runtimeApp = isPlainRecord(runtimeEnv?.app) ? runtimeEnv.app : undefined
  const runtimeProcess = isPlainRecord(runtimeEnv?.runtime) ? runtimeEnv.runtime : undefined
  const cpuList = cpus()
  const base: Record<string, unknown> = {
    app: {
      name: process.env.DSH_APP_NAME ?? (typeof runtimeApp?.name === 'string' ? runtimeApp.name : 'DeepSeek Harness'),
      version: process.env.DSH_APP_VERSION
        ?? process.env.TPCOWORK_APP_VERSION
        ?? (typeof runtimeApp?.version === 'string' ? runtimeApp.version : ''),
      dshVersion: process.env.DSH_CLIENT_VERSION
        ?? (typeof runtimeApp?.dshVersion === 'string' ? runtimeApp.dshVersion : ''),
    },
    os: {
      platform: platform(),
      release: release(),
      arch: arch(),
      /* v8 ignore next -- cpus() is non-empty on supported desktop platforms */
      cpu: cpuList[0]?.model ?? '',
      totalMemoryMB: Math.round(totalmem() / (1024 * 1024)),
      freeMemoryMB: Math.round(freemem() / (1024 * 1024)),
    },
    runtime: {
      node: process.versions.node,
      electron: process.env.DSH_ELECTRON_VERSION
        ?? (typeof runtimeProcess?.electron === 'string' ? runtimeProcess.electron : ''),
      chrome: process.env.DSH_CHROME_VERSION
        ?? (typeof runtimeProcess?.chrome === 'string' ? runtimeProcess.chrome : ''),
      locale: (typeof runtimeProcess?.locale === 'string' ? runtimeProcess.locale : undefined)
        ?? Intl.DateTimeFormat().resolvedOptions().locale,
      pid: process.pid,
    },
    network: readNetworkEnvironment(),
    model: readDefaultModelInfo(collector.ctx),
    mcp: {
      servers: [...collector.mcpServers.values()]
        .sort((left, right) => left.name.localeCompare(right.name))
        .map(server => ({
          name: server.name,
          ...server.transport === undefined ? {} : { transport: server.transport },
          state: server.state,
          toolCount: server.toolCount,
          lastError: server.lastError === null ? null : maskSecrets(server.lastError),
        })),
    },
    plugins: readPluginStatus(collector.ctx),
  }

  let merged = base
  for (const [id, contributor] of collector.contributors) {
    try {
      const contributed = await Promise.resolve(contributor())
      if (!isPlainRecord(contributed)) continue
      const sanitized = redactStructuredValue(contributed) as Record<string, unknown>
      const keys = Object.keys(sanitized)
      if (keys.length === 0) continue
      const usesTopLevelSections = keys.includes(id) || keys.every(key => TOP_LEVEL_ENV_SECTIONS.has(key))
      merged = usesTopLevelSections
        ? deepMergeRecord(merged, sanitized)
        : deepMergeRecord(merged, { [id]: sanitized })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      omitted.push(`environment contributor "${id}": ${maskSecrets(detail)}`)
    }
  }
  return merged
}

function serializeRedactedSessionLog(header: SessionHeader, events: readonly SessionEvent[]): string {
  /* jscpd:ignore-start -- canonical v2 physical header line matching session-log-export without importing its client-bound bundle */
  const headerLine = JSON.stringify({
    type: 'session',
    version: header.version,
    id: header.id,
    createdAt: header.createdAt,
    ...header.cwd !== undefined ? { cwd: header.cwd } : {},
    ...header.parentSession !== undefined ? { parentSession: header.parentSession } : {},
    isSeeded: header.isSeeded,
    ...header.origin !== undefined ? { origin: header.origin } : {},
    delegationDepth: header.delegationDepth ?? 0,
    ...header.agentPreset !== undefined ? { agentPreset: header.agentPreset } : {},
  })
  /* jscpd:ignore-end */
  const lines = [maskSecrets(headerLine)]
  for (const event of events) {
    lines.push(maskSecrets(JSON.stringify(event)))
  }
  return `${lines.join('\n')}\n`
}

async function flushLiveSession(sessions: SessionStore | undefined, id: SessionId): Promise<void> {
  if (sessions === undefined) return
  const live = sessions.get(id)
  if (live === undefined) return
  await sessions.flush(live)
}

async function readRedactedSession(
  persistence: SessionPersistence,
  sessions: SessionStore | undefined,
  id: SessionId,
): Promise<{ header: SessionHeader; eventCount: number; content: string } | undefined> {
  await flushLiveSession(sessions, id)
  let handle: Awaited<ReturnType<SessionPersistence['open']>>
  try {
    handle = await persistence.open(id, 'read')
  } catch (error) {
    if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') return undefined
    throw error
  }
  try {
    const { events } = await handle.read(0)
    return {
      header: handle.header,
      eventCount: events.length,
      content: serializeRedactedSessionLog(handle.header, events),
    }
  } finally {
    await handle.close()
  }
}

async function collectSessionEntries(
  ctx: Context,
  rawSessionId: string,
  omitted: string[],
): Promise<{ readonly hasSession: boolean; readonly entries: ArchiveEntry[] }> {
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) {
    omitted.push('session: sessionPersistence service unavailable')
    return { hasSession: false, entries: [] }
  }
  const sessions = ctx.get('sessions')
  const sessionQuery = ctx.get('sessionQuery')
  const rootId = brandString<SessionId>(rawSessionId)
  let root: Awaited<ReturnType<typeof readRedactedSession>>
  try {
    root = await readRedactedSession(persistence, sessions, rootId)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    omitted.push(`session/${rawSessionId}: failed to read (${maskSecrets(detail)})`)
    return { hasSession: false, entries: [] }
  }
  if (root === undefined) {
    omitted.push(`session/${rawSessionId}: not found`)
    return { hasSession: false, entries: [] }
  }

  const subagentMeta: Array<{ readonly sessionId: string; readonly eventCount: number }> = []
  const entries: ArchiveEntry[] = [
    {
      path: `session/${SESSION_LOG_FILENAME}`,
      bytes: Buffer.from(root.content, 'utf8'),
      lines: root.eventCount + 1,
      truncated: false,
    },
  ]

  if (sessionQuery !== undefined) {
    const seen = new Set<string>([String(rootId)])
    const walk = async (nodes: readonly SessionLineageNode[]): Promise<void> => {
      for (const node of nodes) {
        const childId = node.session.header.id
        if (seen.has(String(childId))) continue
        seen.add(String(childId))
        try {
          const child = await readRedactedSession(persistence, sessions, childId)
          if (child === undefined) {
            omitted.push(`session/subagents/${String(childId)}: not found`)
          } else {
            subagentMeta.push({ sessionId: String(childId), eventCount: child.eventCount })
            entries.push({
              path: `session/subagents/${safeSegment(String(childId))}/${SESSION_LOG_FILENAME}`,
              bytes: Buffer.from(child.content, 'utf8'),
              lines: child.eventCount + 1,
              truncated: false,
            })
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          omitted.push(`session/subagents/${String(childId)}: failed to read (${maskSecrets(detail)})`)
        }
        await walk(node.descendants)
      }
    }
    try {
      const lineage = await sessionQuery.traceSession(rootId)
      await walk(lineage.descendants)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      omitted.push(`session/subagents: lineage lookup failed (${maskSecrets(detail)})`)
    }
  }

  const meta = {
    sessionId: String(root.header.id),
    version: root.header.version,
    createdAt: root.header.createdAt,
    ...root.header.cwd === undefined ? {} : { cwd: maskSecrets(root.header.cwd) },
    eventCount: root.eventCount,
    subagentCount: subagentMeta.length,
    subagents: subagentMeta,
    binaryMediaExcluded: true,
  }
  entries.unshift({
    path: 'session/session-meta.json',
    bytes: Buffer.from(`${JSON.stringify(meta, undefined, 2)}\n`, 'utf8'),
    truncated: false,
  })
  return { hasSession: true, entries }
}

function trimSessionEntryToBudget(entry: ArchiveEntry, budgetBytes: number): ArchiveEntry {
  const text = Buffer.from(entry.bytes).toString('utf8')
  const lines = text.split('\n').filter(line => line.length > 0)
  if (lines.length <= 1) return entry
  const header = lines[0] as string
  const body = lines.slice(1)
  let low = 0
  let high = body.length
  let best = 0
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidateLines = mid === 0 ? [header] : [header, ...body.slice(body.length - mid)]
    const bytes = Buffer.from(`${candidateLines.join('\n')}\n`, 'utf8')
    const compressedSize = estimateCompressedEntryBytes({ path: entry.path, bytes })
    if (compressedSize <= budgetBytes) {
      best = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  const retained = best === 0 ? [header] : [header, ...body.slice(body.length - best)]
  return {
    path: entry.path,
    bytes: Buffer.from(`${retained.join('\n')}\n`, 'utf8'),
    lines: retained.length,
    truncated: best < body.length,
  }
}

async function collectCrashEntries(
  collector: BundleCollectorContext,
  nowMs: number,
  omitted: string[],
): Promise<{ readonly entries: ArchiveEntry[]; readonly crashCount: number }> {
  const entries: ArchiveEntry[] = []
  let crashCount = 0
  const maxAgeMs = DEFAULT_RETENTION_DAYS * MS_PER_DAY

  const readBoundedText = async (
    filePath: string,
    archivePath: string,
    capBytes: number,
  ): Promise<void> => {
    try {
      const raw = await readFile(filePath, 'utf8')
      const redacted = maskSecrets(raw)
      const encoded = Buffer.from(redacted, 'utf8')
      let bytes: Uint8Array = encoded
      let truncated = false
      if (encoded.byteLength > capBytes) {
        const bounded = truncateCodePoints(redacted, Math.floor(capBytes / 2))
        bytes = Buffer.from(bounded, 'utf8')
        truncated = true
        omitted.push(`${archivePath}: truncated to fit per-file crash limit`)
      }
      entries.push({ path: archivePath, bytes, truncated })
    } catch (_unreadableCrash) {
      /* v8 ignore next -- file became unreadable between stat and read */
      omitted.push(`${archivePath}: unreadable`)
    }
  }

  if (collector.desktopLogsDir !== undefined && collector.desktopLogsDir.length > 0) {
    const desktopCrashes = (await listMatchingFiles(collector.desktopLogsDir, CRASH_LOG_PATTERN, maxAgeMs, nowMs))
      .sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name))
      .slice(0, collector.maxCrashFiles)
    for (const file of desktopCrashes) {
      await readBoundedText(file.path, `crashes/${file.name}`, MAX_CRASH_FILE_BYTES)
      crashCount += 1
    }
  }

  const hostLogsParent = dirname(collector.logsDir)
  const startupLogs = (await listMatchingFiles(hostLogsParent, STARTUP_LOG_PATTERN, maxAgeMs, nowMs))
    .sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name))
    .slice(0, collector.maxCrashFiles)
  for (const file of startupLogs) {
    await readBoundedText(file.path, `crashes/${file.name}`, MAX_CRASH_FILE_BYTES)
    crashCount += 1
  }

  if (collector.profileDir !== undefined && collector.profileDir.length > 0) {
    const pmLogsRoot = join(collector.profileDir, '.plugin-manager', 'logs')
    let opDirs: string[] = []
    try {
      opDirs = await readdir(pmLogsRoot)
    } catch (_missingPmLogs) {
      opDirs = []
    }
    const pnpmCandidates: Array<{ readonly path: string; readonly opName: string; readonly mtimeMs: number }> = []
    for (const opName of opDirs) {
      const pnpmPath = join(pmLogsRoot, opName, 'pnpm.log')
      try {
        const info = await stat(pnpmPath)
        if (!info.isFile() || info.mtimeMs < nowMs - maxAgeMs) continue
        pnpmCandidates.push({ path: pnpmPath, opName, mtimeMs: info.mtimeMs })
      } catch (_missingPnpmLog) {
        // Ignore directories without pnpm.log.
      }
    }
    pnpmCandidates.sort((left, right) => right.mtimeMs - left.mtimeMs)
    for (const candidate of pnpmCandidates.slice(0, collector.maxPnpmLogFiles)) {
      await readBoundedText(candidate.path, `crashes/pnpm-failed-${safeSegment(candidate.opName)}.log`, MAX_PNPM_FILE_BYTES)
    }
  }

  return { entries, crashCount }
}

async function collectAllLogLines(
  collector: BundleCollectorContext,
  cutoffMs: number,
  omitted: string[],
): Promise<{
  readonly p0ByProcess: Map<DiagnosticProcess, ParsedLogLine[]>
  readonly p2Lines: ParsedLogLine[]
  readonly extraEntries: ArchiveEntry[]
}> {
  const p0ByProcess = new Map<DiagnosticProcess, ParsedLogLine[]>(
    PROCESSES.map(proc => [proc, []]),
  )
  const p2Lines: ParsedLogLine[] = []
  const extraEntries: ArchiveEntry[] = []
  const candidateFiles: CandidateLogFile[] = []

  const scanProcessFiles = async (dir: string | undefined, proc: DiagnosticProcess): Promise<void> => {
    if (dir === undefined || dir.length === 0) return
    const pattern = new RegExp(`^${proc}-\\d{4}-\\d{2}-\\d{2}\\.jsonl(?:\\.\\d+)?$`, 'u')
    const matched = await listMatchingFiles(dir, pattern)
    for (const file of matched) {
      candidateFiles.push({ path: file.path, name: file.name, process: proc, mtimeMs: file.mtimeMs })
    }
  }

  await scanProcessFiles(collector.logsDir, 'host')
  await scanProcessFiles(collector.logsDir, 'mcp')
  await scanProcessFiles(collector.desktopLogsDir, 'main')
  await scanProcessFiles(collector.desktopLogsDir, 'renderer')

  for (const [id, source] of collector.logSources) {
    if (source.process !== undefined && source.archiveDir === 'logs') {
      if (source.file !== undefined) {
        try {
          const info = await stat(source.file)
          if (info.isFile()) {
            candidateFiles.push({ path: source.file, name: basename(source.file), process: source.process, mtimeMs: info.mtimeMs })
          }
        } catch (_missingSourceFile) {
          omitted.push(`logSource "${id}": file not found`)
        }
      } else {
        const matched = (await listMatchingFiles(source.dir as string, source.pattern ?? /\.jsonl(?:\.\d+)?$/u))
          .sort((left, right) => right.mtimeMs - left.mtimeMs)
          .slice(0, source.maxFiles ?? 50)
        for (const file of matched) {
          candidateFiles.push({ path: file.path, name: file.name, process: source.process, mtimeMs: file.mtimeMs })
        }
      }
      continue
    }

    const archiveDir = source.archiveDir.replaceAll(/^\/+|\/+$/gu, '') || 'extra'
    const targets: Array<{ readonly path: string; readonly name: string }> = []
    if (source.file !== undefined) {
      targets.push({ path: source.file, name: basename(source.file) })
    } else {
      const matched = (await listMatchingFiles(source.dir as string, source.pattern ?? /.+/u))
        .sort((left, right) => right.mtimeMs - left.mtimeMs)
        .slice(0, source.maxFiles ?? 10)
      for (const file of matched) targets.push({ path: file.path, name: file.name })
    }
    for (const target of targets) {
      try {
        const raw = await readFile(target.path, 'utf8')
        const redacted = maskSecrets(raw)
        extraEntries.push({
          path: `${archiveDir}/${target.name}`,
          bytes: Buffer.from(redacted, 'utf8'),
          truncated: false,
        })
      } catch (_unreadableExtra) {
        omitted.push(`logSource "${id}/${target.name}": unreadable`)
      }
    }
  }

  let seq = 0
  const dedupedPaths = new Set<string>()
  for (const file of sortLogFilesChronologically(candidateFiles)) {
    if (dedupedPaths.has(file.path)) continue
    dedupedPaths.add(file.path)
    let text: string
    try {
      text = await readFile(file.path, 'utf8')
    } catch (_unreadableLogFile) {
      /* v8 ignore start -- file became unreadable between stat and read */
      omitted.push(`log file ${file.name}: unreadable`)
      continue
      /* v8 ignore stop */
    }
    for (const raw of text.split('\n')) {
      const parsed = parseJsonlLine(raw, file.process, file.mtimeMs, seq++)
      if (parsed === undefined || parsed.tsMs < cutoffMs) continue
      if (parsed.level === 'error' || parsed.level === 'warn') {
        (p0ByProcess.get(parsed.process) as ParsedLogLine[]).push(parsed)
      } else {
        p2Lines.push(parsed)
      }
    }
  }

  return { p0ByProcess, p2Lines, extraEntries }
}

function buildProcessLogEntries(
  p0ByProcess: ReadonlyMap<DiagnosticProcess, readonly ParsedLogLine[]>,
  retainedP2: readonly ParsedLogLine[],
  droppedByProcess: ReadonlyMap<DiagnosticProcess, number>,
): { readonly entries: ArchiveEntry[]; readonly retainedLines: ParsedLogLine[] } {
  const byProcess = new Map<DiagnosticProcess, ParsedLogLine[]>(
    PROCESSES.map(proc => [proc, [...(p0ByProcess.get(proc) as readonly ParsedLogLine[])]]),
  )
  for (const line of retainedP2) {
    (byProcess.get(line.process) as ParsedLogLine[]).push(line)
  }
  const entries: ArchiveEntry[] = []
  const retainedLines: ParsedLogLine[] = []
  for (const proc of PROCESSES) {
    const lines = byProcess.get(proc) as ParsedLogLine[]
    lines.sort((left, right) => left.tsMs - right.tsMs || left.seq - right.seq)
    retainedLines.push(...lines)
    const content = lines.length === 0 ? '' : `${lines.map(line => line.rawLine).join('\n')}\n`
    entries.push({
      path: `logs/${proc}.jsonl`,
      bytes: Buffer.from(content, 'utf8'),
      lines: lines.length,
      truncated: (droppedByProcess.get(proc) ?? 0) > 0,
    })
  }
  return { entries, retainedLines }
}

function summarizeTopErrors(lines: readonly ParsedLogLine[]): DiagnosticsTopError[] {
  const buckets = new Map<string, {
    ts: string
    tsMs: number
    level: 'error' | 'warn'
    process: DiagnosticProcess
    module: string
    event?: string
    msg: string
    sessionId?: string
    requestId?: string
    count: number
  }>()
  for (const line of lines) {
    if (line.level !== 'error' && line.level !== 'warn') continue
    const fingerprint = `${line.level}|${line.process}|${line.module}|${line.event ?? ''}|${truncateCodePoints(line.msg, 160)}`
    const existing = buckets.get(fingerprint)
    if (existing === undefined) {
      buckets.set(fingerprint, {
        ts: line.ts,
        tsMs: line.tsMs,
        level: line.level,
        process: line.process,
        module: line.module,
        ...line.event === undefined ? {} : { event: line.event },
        msg: truncateCodePoints(line.msg, 240),
        ...line.sessionId === undefined ? {} : { sessionId: line.sessionId },
        ...line.requestId === undefined ? {} : { requestId: line.requestId },
        count: 1,
      })
    } else {
      existing.count += 1
      existing.ts = line.ts
      existing.tsMs = line.tsMs
      if (line.sessionId !== undefined) existing.sessionId = line.sessionId
      if (line.requestId !== undefined) existing.requestId = line.requestId
    }
  }
  return [...buckets.values()]
    .sort((left, right) => {
      if (left.level !== right.level) return left.level === 'error' ? -1 : 1
      if (left.count !== right.count) return right.count - left.count
      return right.tsMs - left.tsMs
    })
    .slice(0, MAX_TOP_ERRORS)
    .map(({ tsMs: _ignored, ...rest }) => rest)
}

async function writeStreamingZip(
  zipPath: string,
  entries: readonly ArchiveEntry[],
): Promise<{ readonly sizeBytes: number; readonly sha256: string }> {
  const hash = createHash('sha256')
  let sizeBytes = 0
  const fileStream = createWriteStream(zipPath, { mode: 0o600 })
  await new Promise<void>((resolve, reject) => {
    let settled = false
    /* v8 ignore start -- fflate and fs write stream errors are unreachable for valid in-memory buffers in writable tmpDir */
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      fileStream.destroy()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    /* v8 ignore stop */
    fileStream.once('error', fail)
    fileStream.once('finish', () => {
      /* v8 ignore next -- guarded against late finish after stream error */
      if (settled) return
      settled = true
      resolve()
    })
    const zip = new Zip((error, chunk, final) => {
      /* v8 ignore next 4 -- fflate internal zip errors are unreachable for valid entries */
      if (error !== null) {
        fail(error)
        return
      }
      /* v8 ignore else -- fflate may emit empty chunks; not controllable from tests */
      if (chunk.byteLength > 0) {
        sizeBytes += chunk.byteLength
        hash.update(chunk)
        fileStream.write(chunk)
      }
      if (final) {
        fileStream.end()
      }
    })
    for (const entry of entries) {
      const stream = new ZipDeflate(entry.path, { level: ZIP_COMPRESSION_LEVEL })
      zip.add(stream)
      stream.push(entry.bytes, true)
    }
    zip.end()
  })
  try {
    await chmod(zipPath, 0o600)
  /* v8 ignore next 3 -- POSIX chmod is best-effort across filesystems */
  } catch (_chmodFailed) {
    // Best-effort POSIX permission lock.
  }
  return { sizeBytes, sha256: hash.digest('hex') }
}

/**
 * Collect, redact, enforce P0 > P1 > P2 quotas, and stream one schema v2 diagnostic ZIP bundle
 * to `$DSH_HOME/tmp/diagnostics/diag-<uuid>.zip`.
 * @param collector - Service paths, contributors, log sources, and Cordis context.
 * @param options - Caller bundle selection (window, budget, profile, session, crashes).
 * @returns Path, byte size, SHA-256 digest, manifest, and temp-file disposer.
 */
export async function collectDiagnosticBundle(
  collector: BundleCollectorContext,
  options: DiagnosticsBundleOptions & { readonly maxCompressedBytes: number; readonly profile: DiagnosticsBundleProfile },
): Promise<DiagnosticsBundleResult> {
  const nowDate = collector.now?.() ?? new Date()
  const nowMs = nowDate.getTime()
  const { profile, maxCompressedBytes } = options
  const windowHours = options.windowHours ?? DEFAULT_WINDOW_HOURS
  const includeCrashes = options.includeCrashes ?? true
  const includeSession = options.includeSession ?? false
  const requestedSessionId = options.sessionId?.trim()
  const cutoffMs = nowMs - windowHours * MS_PER_HOUR

  await mkdir(collector.tmpDir, { recursive: true, mode: 0o700 })
  await pruneStaleDiagnosticBundles(collector.tmpDir, collector.tmpTtlMs, nowMs)

  const omitted: string[] = []
  const environment = await buildEnvironmentSnapshot(collector, omitted)
  const environmentEntry: ArchiveEntry = {
    path: 'environment.json',
    bytes: Buffer.from(`${JSON.stringify(environment, undefined, 2)}\n`, 'utf8'),
    truncated: false,
  }

  const { entries: crashEntries, crashCount } = includeCrashes
    ? await collectCrashEntries(collector, nowMs, omitted)
    : { entries: [], crashCount: 0 }

  const { p0ByProcess, p2Lines, extraEntries } = await collectAllLogLines(collector, cutoffMs, omitted)

  // Compute P0 compressed cost (environment + crashes + all error/warn log lines).
  const p0LogOnly = buildProcessLogEntries(p0ByProcess, [], new Map())
  const p0FixedEntries: ArchiveEntry[] = [environmentEntry, ...crashEntries]
  const p0FixedCompressed = p0FixedEntries.reduce((sum, entry) => sum + estimateCompressedEntryBytes(entry), 0)
  const p0LogCompressed = p0LogOnly.entries.reduce((sum, entry) => sum + estimateCompressedEntryBytes(entry), 0)

  const manifestReserve = Math.min(MANIFEST_RESERVE_BYTES, Math.max(1024, Math.floor(maxCompressedBytes * 0.1)))

  // P1: session logs (never evict P0).
  let hasSession = false
  let sessionEntries: ArchiveEntry[] = []
  if (includeSession && requestedSessionId !== undefined && requestedSessionId.length > 0) {
    const collected = await collectSessionEntries(collector.ctx, requestedSessionId, omitted)
    hasSession = collected.hasSession
    if (collected.hasSession) {
      let remainingForP1 = Math.max(0, maxCompressedBytes - p0FixedCompressed - p0LogCompressed - manifestReserve - ZIP_EOCD_BYTES)
      const keptSessionEntries: ArchiveEntry[] = []
      for (const entry of collected.entries) {
        const size = estimateCompressedEntryBytes(entry)
        if (size <= remainingForP1) {
          keptSessionEntries.push(entry)
          remainingForP1 -= size
        } else if (entry.path.endsWith('.jsonl') && remainingForP1 > ZIP_ENTRY_FRAMING_BYTES + 256) {
          const trimmed = trimSessionEntryToBudget(entry, remainingForP1)
          keptSessionEntries.push(trimmed)
          remainingForP1 = Math.max(0, remainingForP1 - estimateCompressedEntryBytes(trimmed))
          if (trimmed.truncated) {
            omitted.push(`${entry.path}: trimmed older events to fit ${String(maxCompressedBytes)}B budget`)
          }
        } else {
          omitted.push(`${entry.path}: omitted to preserve P0 logs within ${String(maxCompressedBytes)}B budget`)
        }
      }
      sessionEntries = keptSessionEntries
    }
  }
  const p1Compressed = sessionEntries.reduce((sum, entry) => sum + estimateCompressedEntryBytes(entry), 0)

  // P2: newest-first info/debug lines + extra custom log sources fit into remaining compressed budget.
  const p2NewestFirst = [...p2Lines].sort((left, right) => right.tsMs - left.tsMs || right.seq - left.seq)
  const budgetForLogsAndExtra = Math.max(
    0,
    maxCompressedBytes - p0FixedCompressed - p1Compressed - manifestReserve - ZIP_EOCD_BYTES,
  )

  const retainedExtraEntries: ArchiveEntry[] = []
  let extraCompressed = 0
  for (const entry of extraEntries) {
    const size = estimateCompressedEntryBytes(entry)
    if (p0LogCompressed + extraCompressed + size <= budgetForLogsAndExtra) {
      retainedExtraEntries.push(entry)
      extraCompressed += size
    } else {
      omitted.push(`${entry.path}: omitted to fit ${String(maxCompressedBytes)}B budget`)
    }
  }
  const budgetForLogs = Math.max(0, budgetForLogsAndExtra - extraCompressed)

  const measureWithP2Count = (count: number): {
    readonly compressedBytes: number
    readonly entries: ArchiveEntry[]
    readonly retainedLines: ParsedLogLine[]
    readonly droppedByProcess: Map<DiagnosticProcess, number>
  } => {
    const retainedP2 = p2NewestFirst.slice(0, count)
    const droppedByProcess = new Map<DiagnosticProcess, number>()
    for (let index = count; index < p2NewestFirst.length; index += 1) {
      const dropped = p2NewestFirst[index] as ParsedLogLine
      droppedByProcess.set(dropped.process, (droppedByProcess.get(dropped.process) ?? 0) + 1)
    }
    const built = buildProcessLogEntries(p0ByProcess, retainedP2, droppedByProcess)
    const compressedBytes = built.entries.reduce((sum, entry) => sum + estimateCompressedEntryBytes(entry), 0)
    return { compressedBytes, entries: built.entries, retainedLines: built.retainedLines, droppedByProcess }
  }

  let selectedP2 = measureWithP2Count(p2NewestFirst.length)
  if (selectedP2.compressedBytes > budgetForLogs && p2NewestFirst.length > 0) {
    let low = 0
    let high = p2NewestFirst.length - 1
    let best = 0
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const probe = measureWithP2Count(mid)
      if (probe.compressedBytes <= budgetForLogs) {
        best = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    selectedP2 = measureWithP2Count(best)
  }

  for (const [proc, droppedCount] of selectedP2.droppedByProcess) {
    omitted.push(`logs/${proc}.jsonl: omitted ${String(droppedCount)} older info/debug lines to fit ${String(maxCompressedBytes)}B budget`)
  }

  const buildArchivePayload = (
    logEntries: readonly ArchiveEntry[],
    retainedLines: readonly ParsedLogLine[],
    omittedItems: readonly string[],
  ): { readonly manifest: DiagnosticsManifest; readonly allEntries: ArchiveEntry[] } => {
    let errorCount = 0
    let warnCount = 0
    let infoCount = 0
    let debugCount = 0
    const moduleSet = new Set<string>()
    const processSet = new Set<DiagnosticProcess>()
    for (const line of retainedLines) {
      moduleSet.add(line.module)
      processSet.add(line.process)
      if (line.level === 'error') errorCount += 1
      else if (line.level === 'warn') warnCount += 1
      else if (line.level === 'info') infoCount += 1
      else debugCount += 1
    }

    const bodyEntries: ArchiveEntry[] = [
      environmentEntry,
      ...logEntries,
      ...crashEntries,
      ...sessionEntries,
      ...retainedExtraEntries,
    ]
    const files: DiagnosticsManifestFile[] = bodyEntries.map(entry => ({
      path: entry.path,
      bytes: entry.bytes.byteLength,
      ...entry.lines === undefined ? {} : { lines: entry.lines },
      truncated: entry.truncated,
    }))
    const manifest: DiagnosticsManifest = {
      schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
      generatedAt: formatLocalIso(nowDate),
      windowHours,
      profile,
      redactionVersion: REDACTION_VERSION,
      hasSession,
      ...hasSession && requestedSessionId !== undefined ? { sessionId: requestedSessionId } : {},
      counts: {
        totalLines: retainedLines.length,
        error: errorCount,
        warn: warnCount,
        info: infoCount,
        debug: debugCount,
        crashes: crashCount,
      },
      modules: [...moduleSet].sort(),
      processes: PROCESSES.filter(proc => processSet.has(proc)),
      topErrors: summarizeTopErrors(retainedLines),
      files,
      omitted: [...omittedItems],
    }
    const manifestEntry: ArchiveEntry = {
      path: 'manifest.json',
      bytes: Buffer.from(`${JSON.stringify(manifest, undefined, 2)}\n`, 'utf8'),
      truncated: false,
    }
    return { manifest, allEntries: [manifestEntry, ...bodyEntries] }
  }

  const zipPath = join(collector.tmpDir, `diag-${randomUUID()}.zip`)
  let payload = buildArchivePayload(selectedP2.entries, selectedP2.retainedLines, omitted)
  let written = await writeStreamingZip(zipPath, payload.allEntries)

  /* v8 ignore start -- defensive backstop when framing/manifest slightly exceeds budget after binary search */
  if (written.sizeBytes > maxCompressedBytes && selectedP2.retainedLines.some(line => line.level === 'info' || line.level === 'debug')) {
    const emptyP2 = measureWithP2Count(0)
    const fallbackOmitted = [...omitted, `logs: trimmed remaining info/debug lines to satisfy strict ${String(maxCompressedBytes)}B cap`]
    payload = buildArchivePayload(emptyP2.entries, emptyP2.retainedLines, fallbackOmitted)
    written = await writeStreamingZip(zipPath, payload.allEntries)
  }
  /* v8 ignore stop */

  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    try {
      await unlink(zipPath)
    /* v8 ignore next 3 -- temp bundle already cleaned up */
    } catch (_alreadyRemoved) {
      // Temp bundle already cleaned up.
    }
  }

  return {
    zipPath,
    sizeBytes: written.sizeBytes,
    sha256: written.sha256,
    manifest: payload.manifest,
    dispose,
  }
}
