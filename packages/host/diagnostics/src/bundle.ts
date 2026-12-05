/** Single-tier 10 MiB schema v2 diagnostic ZIP collector: mtime pre-filtering, structured redaction, single-pass ZIP streaming. */

import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { chmod, mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { arch, cpus, freemem, platform, release, totalmem } from 'node:os'
import { Zip, ZipDeflate } from 'fflate'
import { FiberState, type Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { sessionFormatLogFilename } from '@deepseek-ai/dsh-session-format'
import type { SessionLineageNode } from '@deepseek-ai/dsh-session-query'
import { formatLocalIso, maskSecrets, redactStructuredValue, truncateCodePoints } from './redaction.ts'
import {
  DIAG_DEFAULTS, DIAGNOSTICS_SCHEMA_VERSION, MAX_BUNDLE_BYTES, REDACTION_VERSION,
  type DiagnosticLogEntry, type DiagnosticLogLevel, type DiagnosticLogSource, type DiagnosticProcess,
  type DiagnosticsBundleResult, type DiagnosticsEnvironmentContributor,
  type DiagnosticsEnvironmentSummary, type DiagnosticsManifest, type DiagnosticsTopError,
} from './types.ts'

const PROCS: readonly DiagnosticProcess[] = ['main', 'host', 'renderer']
const TOP_ENV = new Set(['app', 'os', 'runtime', 'network', 'model', 'mcp', 'plugins', 'tpcowork'])
const [CRASH_RE, STARTUP_RE, DIAG_ZIP_RE] = [/^crash-.*\.log$/u, /^startup-.*\.log$/u, /^diag-[0-9a-f-]+\.zip$/iu]
const SESSION_LOG_FILE = sessionFormatLogFilename(4)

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
  readonly retentionDays: number
  readonly maxCrashFiles: number
  readonly tmpTtlMs: number
  readonly contributors: ReadonlyMap<string, DiagnosticsEnvironmentContributor>
  readonly logSources: ReadonlyMap<string, DiagnosticLogSource>
  readonly mcpServers: ReadonlyMap<string, TrackedMcpServerState>
  readonly now?: () => Date
}

interface ParsedLine {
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
  readonly lineBytes: number
  readonly seq: number
}
interface ArchiveEntry { readonly path: string; readonly bytes: Uint8Array; readonly lines?: number; readonly truncated: boolean }
interface FileInfo { readonly path: string; readonly name: string; readonly mtimeMs: number; readonly size: number }
interface FitResult { readonly kept: ArchiveEntry[]; readonly used: number; readonly truncated: boolean }
interface EnvResult { readonly full: Record<string, unknown>; readonly summary: DiagnosticsEnvironmentSummary }
interface WindowLogs { readonly lines: ParsedLine[]; readonly extraEntries: ArchiveEntry[] }
interface ResolvedBundleOptions {
  readonly windowHours: number
  readonly maxCompressedBytes: number
  readonly includeCrashes: boolean
  readonly includeSession: boolean
  readonly sessionId?: string
}

const safeSeg = (v: string): string => v.replaceAll(/[^A-Za-z0-9_-]/gu, '_') || 'unknown'
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const errMsg = (e: unknown): string => maskSecrets(e instanceof Error ? e.message : String(e))
const toStr = (v: unknown): string => (typeof v === 'string' ? v : '')
const jsonBuf = (v: unknown): Buffer => Buffer.from(`${JSON.stringify(v, undefined, 2)}\n`, 'utf8')
const deepMerge = (t: Record<string, unknown>, s: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...t }
  for (const [k, v] of Object.entries(s)) out[k] = isRec(out[k]) && isRec(v) ? deepMerge(out[k], v) : v
  return out
}

async function readBoundedTail(filePath: string, cap: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const h = await open(filePath, 'r')
  try {
    const { size } = await h.stat()
    const [truncated, len] = [size > cap, Math.min(size, cap)]
    const buf = Buffer.allocUnsafe(len)
    let read = 0
    while (read < len) {
      const { bytesRead } = await h.read(buf, read, len - read, (truncated ? size - len : 0) + read)
      /* v8 ignore next -- concurrent truncation */
      if (bytesRead === 0) break
      read += bytesRead
    }
    const redacted = maskSecrets(buf.subarray(0, read).toString('utf8'))
    const encoded = Buffer.from(redacted, 'utf8')
    return encoded.byteLength > cap
      ? { bytes: Buffer.from(truncateCodePoints(redacted, Math.floor(cap / 2)), 'utf8'), truncated: true }
      : { bytes: encoded, truncated }
  } finally { await h.close() }
}

function parseJsonlLine(raw: string, fbProc: DiagnosticProcess, fbTsMs: number, seq: number): ParsedLine | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  try {
    const p: unknown = JSON.parse(trimmed)
    if (isRec(p) && typeof p.msg === 'string' && typeof p.level === 'string') {
      const r = redactStructuredValue(p, 16_384, 16) as Record<string, unknown>
      const level = (r.level === 'debug' || r.level === 'info' || r.level === 'warn' || r.level === 'error') ? r.level : 'info'
      const process = (r.process === 'main' || r.process === 'host' || r.process === 'renderer') ? r.process : fbProc
      const ts = typeof r.ts === 'string' ? r.ts : formatLocalIso(new Date(fbTsMs))
      const [ms, rawLine] = [Date.parse(ts), JSON.stringify(r)]
      return {
        process, level, module: typeof r.module === 'string' && r.module.length > 0 ? r.module : 'unknown',
        ...typeof r.event === 'string' ? { event: r.event } : {}, msg: r.msg as string, ts, tsMs: Number.isFinite(ms) ? ms : fbTsMs,
        ...typeof r.sessionId === 'string' ? { sessionId: r.sessionId } : {},
        ...typeof r.requestId === 'string' ? { requestId: r.requestId } : {},
        rawLine, lineBytes: Buffer.byteLength(rawLine, 'utf8') + 1, seq,
      }
    }
  } catch (_nonJson) { /* wrap raw lines into synthetic JSONL */ }
  const [ts, msg] = [formatLocalIso(new Date(fbTsMs)), truncateCodePoints(maskSecrets(trimmed), 16_384)]
  const rawLine = JSON.stringify({ ts, level: 'info', process: fbProc, module: 'raw', msg } satisfies DiagnosticLogEntry)
  return { process: fbProc, level: 'info', module: 'raw', msg, ts, tsMs: fbTsMs, rawLine, lineBytes: Buffer.byteLength(rawLine, 'utf8') + 1, seq }
}

async function listFiles(dir: string, pattern: RegExp, minMtimeMs?: number): Promise<FileInfo[]> {
  let names: string[]
  try { names = await readdir(dir) } catch (_missing) { return [] }
  const out: FileInfo[] = []
  for (const name of names) {
    if (!pattern.test(name)) continue
    const path = join(dir, name)
    try {
      const i = await stat(path)
      if (i.isFile() && (minMtimeMs === undefined || i.mtimeMs >= minMtimeMs)) out.push({ path, name, mtimeMs: i.mtimeMs, size: i.size })
    } catch (_statFailed) { /* v8 ignore next */ }
  }
  return out
}

/**
 * Remove stale `diag-*.zip` temporary bundles older than `ttlMs` from `tmpDir`.
 * @param tmpDir - Directory holding temporary diagnostic ZIP files.
 * @param ttlMs - Maximum allowed age in milliseconds.
 * @param nowMs - Current epoch time in milliseconds.
 */
export async function pruneStaleDiagnosticBundles(
  tmpDir: string, ttlMs: number = DIAG_DEFAULTS.tmpTtlMs, nowMs = Date.now(),
): Promise<void> {
  for (const f of await listFiles(tmpDir, DIAG_ZIP_RE)) {
    if (nowMs - f.mtimeMs >= ttlMs) { try { await unlink(f.path) } catch (_unlinkFailed) { /* v8 ignore next */ } }
  }
}

async function buildEnvironment(c: BundleCollectorContext, omitted: string[]): Promise<EnvResult> {
  let rt: Record<string, unknown> | undefined
  if (c.desktopLogsDir) {
    try {
      const p: unknown = JSON.parse(await readFile(join(c.desktopLogsDir, 'runtime-env.json'), 'utf8'))
      if (isRec(p)) rt = redactStructuredValue(p) as Record<string, unknown>
    } catch (_unreadable) { /* optional desktop runtime-env */ }
  }
  const [rtApp, rtProc] = [isRec(rt?.app) ? rt.app : undefined, isRec(rt?.runtime) ? rt.runtime : undefined]
  const sel = c.ctx.get('agentDefaultModel')?.currentSelection()
  const [loaded, failed]: [string[], string[]] = [[], []]
  for (const e of c.ctx.get('loader')?.entries() ?? []) {
    const label = `${e.options.id} (${e.options.name})`
    try { if (!e.disabled) (e.fiber?.state === FiberState.ACTIVE ? loaded : failed).push(label) } catch (_e) { failed.push(label) }
  }
  const hasEnv = (a: string, b?: string): boolean => ((process.env[a] ?? (b ? process.env[b] : undefined)) ?? '').trim().length > 0
  const mcpList = [...c.mcpServers.values()].sort((a, b) => a.name.localeCompare(b.name)).map(s => ({
    name: s.name, ...s.transport === undefined ? {} : { transport: s.transport },
    state: s.state, toolCount: s.toolCount, lastError: s.lastError === null ? null : maskSecrets(s.lastError),
  }))
  let merged: Record<string, unknown> = {
    app: { name: process.env.DSH_APP_NAME ?? (toStr(rtApp?.name) || 'DeepSeek Harness'), version: process.env.DSH_APP_VERSION ?? process.env.TPCOWORK_APP_VERSION ?? toStr(rtApp?.version), dshVersion: process.env.DSH_CLIENT_VERSION ?? toStr(rtApp?.dshVersion) },
    os: { platform: platform(), release: release(), arch: arch(), /* v8 ignore next */ cpu: cpus()[0]?.model ?? '', totalMemoryMB: Math.round(totalmem() / 1_048_576), freeMemoryMB: Math.round(freemem() / 1_048_576) },
    runtime: {
      node: process.versions.node, electron: process.env.DSH_ELECTRON_VERSION ?? toStr(rtProc?.electron),
      chrome: process.env.DSH_CHROME_VERSION ?? toStr(rtProc?.chrome),
      locale: toStr(rtProc?.locale) || Intl.DateTimeFormat().resolvedOptions().locale, pid: process.pid,
    },
    network: { httpProxy: hasEnv('HTTP_PROXY', 'http_proxy') ? 'configured' : 'none', httpsProxy: hasEnv('HTTPS_PROXY', 'https_proxy') ? 'configured' : 'none', noProxy: (process.env.NO_PROXY ?? process.env.no_proxy ?? '').trim(), extraCaCerts: hasEnv('NODE_EXTRA_CA_CERTS') ? 'configured' : 'none' },
    model: { provider: sel?.provider ?? '', defaultModel: sel?.model ?? '', activeModel: sel?.model ?? '', fallbackActive: false },
    mcp: { servers: mcpList }, plugins: { loaded: loaded.sort(), failed: failed.sort() },
  }
  for (const [id, fn] of c.contributors) {
    try {
      const val = await Promise.resolve(fn())
      if (!isRec(val)) continue
      const san = redactStructuredValue(val) as Record<string, unknown>
      const keys = Object.keys(san)
      if (keys.length > 0) {
        merged = (keys.includes(id) || keys.every(k => TOP_ENV.has(k))) ? deepMerge(merged, san) : deepMerge(merged, { [id]: san })
      }
    } catch (error) { omitted.push(`environment contributor "${id}": ${errMsg(error)}`) }
  }
  const [appR, osR, netR, modR] = [merged.app, merged.os, merged.network, merged.model] as Array<Record<string, unknown>>
  const tpR = isRec(merged.tpcowork) ? merged.tpcowork : undefined
  const tpHub = isRec(tpR?.hub) ? tpR.hub : undefined
  return {
    full: merged,
    summary: {
      appVersion: toStr(appR?.version), dshVersion: toStr(appR?.dshVersion), platform: toStr(osR?.platform),
      arch: toStr(osR?.arch), osRelease: toStr(osR?.release), hubEnv: toStr(tpR?.hubEnv) || toStr(tpHub?.env),
      model: toStr(modR?.activeModel) || toStr(modR?.defaultModel), fallbackActive: modR?.fallbackActive === true,
      proxyConfigured: netR?.httpProxy === 'configured' || netR?.httpsProxy === 'configured',
    },
  }
}

async function collectSession(ctx: Context, rawId: string, omitted: string[]): Promise<{ hasSession: boolean; entries: ArchiveEntry[] }> {
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) { omitted.push('session: sessionPersistence unavailable'); return { hasSession: false, entries: [] } }
  const [sessions, query, rootId] = [ctx.get('sessions'), ctx.get('sessionQuery'), brandString<SessionId>(rawId)]
  const readOne = async (id: SessionId): Promise<{ header: SessionHeader; eventCount: number; content: string } | undefined> => {
    const live = sessions?.get(id); if (live !== undefined) await sessions?.flush(live)
    let handle: Awaited<ReturnType<typeof persistence.open>>
    try { handle = await persistence.open(id, 'read') } catch (error) {
      if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') return undefined
      throw error
    }
    try {
      const [{ events }, h] = [await handle.read(0), handle.header]
      /* jscpd:ignore-start -- canonical v2 physical header fields */
      const hdr = {
        type: 'session', version: h.version, id: h.id, createdAt: h.createdAt,
        ...h.cwd !== undefined ? { cwd: h.cwd } : {}, ...h.parentSession !== undefined ? { parentSession: h.parentSession } : {},
        isSeeded: h.isSeeded, ...h.origin !== undefined ? { origin: h.origin } : {},
        delegationDepth: h.delegationDepth ?? 0, ...h.agentPreset !== undefined ? { agentPreset: h.agentPreset } : {},
      }
      /* jscpd:ignore-end */
      const content = `${[hdr, ...events].map(it => JSON.stringify(redactStructuredValue(it, Number.POSITIVE_INFINITY, 32))).join('\n')}\n`
      return { header: h, eventCount: events.length, content }
    } finally { await handle.close() }
  }
  let root: Awaited<ReturnType<typeof readOne>>
  try { root = await readOne(rootId) } catch (error) { omitted.push(`session/${rawId}: failed to read (${errMsg(error)})`); return { hasSession: false, entries: [] } }
  if (root === undefined) { omitted.push(`session/${rawId}: not found`); return { hasSession: false, entries: [] } }
  const subagents: Array<{ sessionId: string; eventCount: number }> = []
  const entries: ArchiveEntry[] = [{ path: `session/${SESSION_LOG_FILE}`, bytes: Buffer.from(root.content, 'utf8'), lines: root.eventCount + 1, truncated: false }]
  if (query !== undefined) {
    const seen = new Set<string>([String(rootId)])
    const walk = async (nodes: readonly SessionLineageNode[]): Promise<void> => {
      for (const n of nodes) {
        const cid = n.session.header.id
        if (seen.has(String(cid))) continue
        seen.add(String(cid))
        try {
          const ch = await readOne(cid)
          if (ch === undefined) omitted.push(`session/subagents/${String(cid)}: not found`)
          else { subagents.push({ sessionId: String(cid), eventCount: ch.eventCount }); entries.push({ path: `session/subagents/${safeSeg(String(cid))}/${SESSION_LOG_FILE}`, bytes: Buffer.from(ch.content, 'utf8'), lines: ch.eventCount + 1, truncated: false }) }
        } catch (error) { omitted.push(`session/subagents/${String(cid)}: failed to read (${errMsg(error)})`) }
        await walk(n.descendants)
      }
    }
    try { await walk((await query.traceSession(rootId)).descendants) } catch (error) { omitted.push(`session/subagents: lineage lookup failed (${errMsg(error)})`) }
  }
  const meta = {
    sessionId: String(root.header.id), version: root.header.version, createdAt: root.header.createdAt,
    ...root.header.cwd === undefined ? {} : { cwd: maskSecrets(root.header.cwd) },
    eventCount: root.eventCount, subagentCount: subagents.length, subagents, binaryMediaExcluded: true,
  }
  entries.unshift({ path: 'session/session-meta.json', bytes: jsonBuf(meta), truncated: false })
  return { hasSession: true, entries }
}

function trimSessionEntry(entry: ArchiveEntry, budget: number): ArchiveEntry {
  const lines = Buffer.from(entry.bytes).toString('utf8').split('\n').filter(Boolean)
  if (lines.length <= 1) return entry
  const [header, tail]: [string, string[]] = [lines[0] as string, []]
  let used = Buffer.byteLength(header, 'utf8') + 1
  for (let i = lines.length - 1; i >= 1; i -= 1) {
    const line = lines[i] as string
    const size = Buffer.byteLength(line, 'utf8') + 1
    if (used + size > budget) break
    used += size; tail.push(line)
  }
  const retained = [header, ...tail.reverse()]
  return { path: entry.path, bytes: Buffer.from(`${retained.join('\n')}\n`, 'utf8'), lines: retained.length, truncated: retained.length < lines.length }
}

async function collectCrashes(c: BundleCollectorContext, nowMs: number, omitted: string[]): Promise<ArchiveEntry[]> {
  const entries: ArchiveEntry[] = []
  const minMtime = nowMs - c.retentionDays * 86_400_000
  const byNewest = (a: FileInfo, b: FileInfo): number => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name)
  const desk = c.desktopLogsDir ? (await listFiles(c.desktopLogsDir, CRASH_RE, minMtime)).sort(byNewest) : []
  const start = (await listFiles(dirname(c.logsDir), STARTUP_RE, minMtime)).sort(byNewest)
  for (const f of [...desk.slice(0, c.maxCrashFiles), ...start.slice(0, c.maxCrashFiles)]) {
    try {
      const { bytes, truncated } = await readBoundedTail(f.path, 512 * 1024)
      if (truncated) omitted.push(`crashes/${f.name}: truncated older prefix to fit per-file crash limit`)
      entries.push({ path: `crashes/${f.name}`, bytes, truncated })
    } catch (_unreadable) { /* v8 ignore next */ omitted.push(`crashes/${f.name}: unreadable`) }
  }
  return entries
}

async function collectWindowLogs(c: BundleCollectorContext, cutoffMs: number, omitted: string[]): Promise<WindowLogs> {
  const cands: Array<{ path: string; name: string; process: DiagnosticProcess; mtimeMs: number }> = []
  const extraEntries: ArchiveEntry[] = []
  for (const [dir, proc] of [[c.logsDir, 'host'], [c.desktopLogsDir, 'main'], [c.desktopLogsDir, 'renderer']] as const) {
    if (!dir) continue
    for (const f of await listFiles(dir, new RegExp(`^${proc}-\\d{4}-\\d{2}-\\d{2}\\.jsonl(?:\\.\\d+)?$`, 'u'), cutoffMs)) {
      cands.push({ path: f.path, name: f.name, process: proc, mtimeMs: f.mtimeMs })
    }
  }
  for (const [id, src] of c.logSources) {
    const isLogs = src.process !== undefined && src.archiveDir === 'logs'
    const targets: Array<{ path: string; name: string }> = src.file !== undefined
      ? [{ path: src.file, name: basename(src.file) }]
      : (await listFiles(src.dir as string, src.pattern ?? (isLogs ? /\.jsonl(?:\.\d+)?$/u : /.+/u), cutoffMs))
        .sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, src.maxFiles ?? (isLogs ? 50 : 10))
    const archiveDir = src.archiveDir.replaceAll(/^\/+|\/+$/gu, '') || 'extra'
    for (const t of targets) {
      if (isLogs) {
        try {
          const i = await stat(t.path)
          if (i.isFile() && i.mtimeMs >= cutoffMs) cands.push({ ...t, process: src.process, mtimeMs: i.mtimeMs })
        } catch (_missing) { omitted.push(`logSource "${id}": file not found`) }
      } else {
        try { const { bytes, truncated } = await readBoundedTail(t.path, 1 << 20); extraEntries.push({ path: `${archiveDir}/${t.name}`, bytes, truncated }) }
        catch (_unreadable) { omitted.push(`logSource "${id}/${t.name}": unreadable`) }
      }
    }
  }
  let seq = 0
  const [seen, lines]: [Set<string>, ParsedLine[]] = [new Set(), []]
  for (const f of cands.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (seen.has(f.path)) continue
    seen.add(f.path)
    let text: string
    try { text = await readFile(f.path, 'utf8') } catch (_unreadable) { /* v8 ignore start */ omitted.push(`log file ${f.name}: unreadable`); continue /* v8 ignore stop */ }
    for (const raw of text.split('\n')) {
      const parsed = parseJsonlLine(raw, f.process, f.mtimeMs, seq++)
      if (parsed !== undefined && parsed.tsMs >= cutoffMs) lines.push(parsed)
    }
  }
  lines.sort((a, b) => a.tsMs - b.tsMs || a.seq - b.seq)
  return { lines, extraEntries }
}

function summarizeTopErrors(lines: readonly ParsedLine[]): DiagnosticsTopError[] {
  const buckets = new Map<string, DiagnosticsTopError & { tsMs: number }>()
  for (const l of lines) {
    if (l.level !== 'error' && l.level !== 'warn') continue
    const key = `${l.level}|${l.process}|${l.module}|${l.event ?? ''}|${truncateCodePoints(l.msg, 160)}`
    const prev = buckets.get(key)
    const [sid, rid] = [l.sessionId ?? prev?.sessionId, l.requestId ?? prev?.requestId]
    buckets.set(key, {
      ts: l.ts, tsMs: l.tsMs, level: l.level, process: l.process, module: l.module,
      ...l.event === undefined ? {} : { event: l.event }, msg: truncateCodePoints(l.msg, 240),
      ...sid === undefined ? {} : { sessionId: sid }, ...rid === undefined ? {} : { requestId: rid },
      count: (prev?.count ?? 0) + 1,
    })
  }
  return [...buckets.values()]
    .sort((a, b) => (b.count - a.count) || (b.tsMs - a.tsMs) || (a.level === b.level ? 0 : (a.level === 'error' ? -1 : 1)))
    .slice(0, 20).map(({ tsMs: _ignored, ...rest }) => rest)
}

function fitEntries(entries: readonly ArchiveEntry[], cap: number, maxBytes: number, omitted: string[]): FitResult {
  const kept: ArchiveEntry[] = []
  let [used, truncated] = [0, false]
  for (const e of entries) {
    if (e.truncated) truncated = true
    if (used + e.bytes.byteLength <= cap) { kept.push(e); used += e.bytes.byteLength }
    else { truncated = true; omitted.push(`${e.path}: omitted to fit ${String(maxBytes)}B budget`) }
  }
  return { kept, used, truncated }
}

async function writeStreamingZip(zipPath: string, entries: readonly ArchiveEntry[]): Promise<{ sizeBytes: number; sha256: string }> {
  const [hash, fileStream] = [createHash('sha256'), createWriteStream(zipPath, { mode: 0o600 })]
  let sizeBytes = 0
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      /* v8 ignore start -- unreachable for valid buffers in writable tmpDir */
      const fail = (err: unknown): void => {
        if (!settled) { settled = true; fileStream.destroy(); reject(err instanceof Error ? err : new Error(String(err))) }
      }
      /* v8 ignore stop */
      fileStream.once('error', fail)
      fileStream.once('finish', () => { /* v8 ignore next */ if (!settled) { settled = true; resolve() } })
      const zip = new Zip((err, chunk, final) => {
        /* v8 ignore next */
        if (err !== null) { fail(err); return }
        /* v8 ignore else */
        if (chunk.byteLength > 0) { sizeBytes += chunk.byteLength; hash.update(chunk); fileStream.write(chunk) }
        if (final) fileStream.end()
      })
      for (const e of entries) { const s = new ZipDeflate(e.path, { level: 6 }); zip.add(s); s.push(e.bytes, true) }
      zip.end()
    })
    try { await chmod(zipPath, 0o600) } catch (_chmodFailed) { /* v8 ignore next */ }
    return { sizeBytes, sha256: hash.digest('hex') }
  /* v8 ignore start -- cleanup partial zip on disk error */
  } catch (error) { await unlink(zipPath).catch(() => undefined); throw error }
  /* v8 ignore stop */
}

/**
 * Collect, redact, trim oldest-first to fit the single-tier 10 MiB cap, and stream one schema v2
 * diagnostic ZIP bundle to `$DSH_HOME/tmp/diagnostics/diag-<uuid>.zip` in a single compression pass.
 * @param collector - Service paths, contributors, log sources, and Cordis context.
 * @param options - Caller bundle selection (window, size cap, session, crashes).
 * @returns Path, byte size, SHA-256 digest, manifest, and temp-file disposer.
 */
export async function collectDiagnosticBundle(
  collector: BundleCollectorContext,
  options: ResolvedBundleOptions,
): Promise<DiagnosticsBundleResult> {
  const nowDate = collector.now?.() ?? new Date()
  const [nowMs, { windowHours, includeCrashes, includeSession }] = [nowDate.getTime(), options]
  const maxBytes = Math.min(options.maxCompressedBytes, MAX_BUNDLE_BYTES)
  const [reqSid, cutoffMs] = [options.sessionId?.trim(), nowMs - windowHours * 3_600_000]
  await mkdir(collector.tmpDir, { recursive: true, mode: 0o700 })
  await pruneStaleDiagnosticBundles(collector.tmpDir, collector.tmpTtlMs, nowMs)

  const baseOmitted: string[] = []
  const env = await buildEnvironment(collector, baseOmitted)
  const envEntry: ArchiveEntry = { path: 'environment.json', bytes: jsonBuf(env.full), truncated: false }
  const crashEntries = includeCrashes ? await collectCrashes(collector, nowMs, baseOmitted) : []
  const session = includeSession && reqSid
    ? await collectSession(collector.ctx, reqSid, baseOmitted)
    : { hasSession: false, entries: [] as ArchiveEntry[] }
  const { lines: allLines, extraEntries } = await collectWindowLogs(collector, cutoffMs, baseOmitted)

  const assemble = (budget: number): { manifest: DiagnosticsManifest; entries: ArchiveEntry[]; usedBytes: number } => {
    const omitted = [...baseOmitted]
    let rem = Math.max(0, budget)
    const keptCrashes = fitEntries(crashEntries, Math.floor(rem * 0.2), maxBytes, omitted)
    rem = Math.max(0, rem - keptCrashes.used)
    let [truncated, sessionUsed] = [keptCrashes.truncated, 0]
    const keptSession: ArchiveEntry[] = []
    if (session.hasSession) {
      let sBudget = Math.floor(rem * 0.4)
      for (const e of session.entries) {
        if (e.bytes.byteLength <= sBudget) { keptSession.push(e); sBudget -= e.bytes.byteLength; sessionUsed += e.bytes.byteLength }
        else if (e.path.endsWith('.jsonl') && sBudget > 256) {
          const t = trimSessionEntry(e, sBudget)
          keptSession.push(t); sBudget = Math.max(0, sBudget - t.bytes.byteLength); sessionUsed += t.bytes.byteLength
          if (t.truncated) { truncated = true; omitted.push(`${e.path}: trimmed older events to fit ${String(maxBytes)}B budget`) }
        } else { truncated = true; omitted.push(`${e.path}: omitted to fit ${String(maxBytes)}B budget`) }
      }
      rem = Math.max(0, rem - sessionUsed)
    }
    const keptExtra = fitEntries(extraEntries, Math.floor(rem * 0.15), maxBytes, omitted)
    truncated = truncated || keptExtra.truncated
    const logBudget = Math.max(0, rem - keptExtra.used)
    let [keepFrom, logUsed] = [allLines.length, 0]
    for (let i = allLines.length - 1; i >= 0; i -= 1) {
      const line = allLines[i] as ParsedLine
      if (logUsed + line.lineBytes > logBudget) break
      logUsed += line.lineBytes; keepFrom = i
    }
    const [dropped, retained] = [allLines.slice(0, keepFrom), allLines.slice(keepFrom)]
    const droppedByProc = new Map<DiagnosticProcess, number>()
    for (const l of dropped) droppedByProc.set(l.process, (droppedByProc.get(l.process) ?? 0) + 1)
    let omittedTimeRange: { readonly from: string; readonly to: string } | null = null
    if (dropped.length > 0) {
      truncated = true
      omittedTimeRange = { from: (dropped[0] as ParsedLine).ts, to: (dropped[dropped.length - 1] as ParsedLine).ts }
      for (const [p, cnt] of droppedByProc) omitted.push(`logs/${p}.jsonl: omitted ${String(cnt)} oldest lines to fit ${String(maxBytes)}B budget`)
    }
    const byProc = new Map<DiagnosticProcess, ParsedLine[]>(PROCS.map(p => [p, []]))
    const counts = { totalLines: retained.length, error: 0, warn: 0, info: 0, debug: 0, crashes: keptCrashes.kept.length }
    const [modules, procs] = [new Set<string>(), new Set<DiagnosticProcess>()]
    for (const l of retained) {
      (byProc.get(l.process) as ParsedLine[]).push(l); modules.add(l.module); procs.add(l.process); counts[l.level] += 1
    }
    const logEntries: ArchiveEntry[] = PROCS.map((p) => {
      const list = byProc.get(p) as ParsedLine[]
      return { path: `logs/${p}.jsonl`, bytes: Buffer.from(list.length === 0 ? '' : `${list.map(l => l.rawLine).join('\n')}\n`, 'utf8'), lines: list.length, truncated: (droppedByProc.get(p) ?? 0) > 0 }
    })
    const body = [envEntry, ...logEntries, ...keptCrashes.kept, ...keptSession, ...keptExtra.kept]
    const files = body.map(e => ({
      path: e.path, bytes: e.bytes.byteLength, ...e.lines === undefined ? {} : { lines: e.lines }, truncated: e.truncated,
    }))
    const manifest: DiagnosticsManifest = {
      schemaVersion: DIAGNOSTICS_SCHEMA_VERSION, generatedAt: formatLocalIso(nowDate), windowHours, maxBytes,
      redactionVersion: REDACTION_VERSION, hasSession: session.hasSession, ...session.hasSession && reqSid ? { sessionId: reqSid } : {},
      truncated, omittedLines: dropped.length, omittedTimeRange, counts, modules: [...modules].sort(),
      processes: PROCS.filter(p => procs.has(p)), environment: env.summary, topErrors: summarizeTopErrors(retained), files, omitted,
    }
    return {
      manifest, entries: [{ path: 'manifest.json', bytes: jsonBuf(manifest), truncated: false }, ...body],
      usedBytes: keptCrashes.used + sessionUsed + keptExtra.used + logUsed,
    }
  }

  const zipPath = join(collector.tmpDir, `diag-${randomUUID()}.zip`)
  let payload = assemble(Math.min(28 << 20, Math.floor(Math.max(0, maxBytes - 2048) * 2.5)))
  let written = await writeStreamingZip(zipPath, payload.entries)
  if (written.sizeBytes > maxBytes && payload.usedBytes > 0) {
    payload = assemble(Math.floor(payload.usedBytes * (Math.max(0, maxBytes - 2048) / written.sizeBytes) * 0.7))
    written = await writeStreamingZip(zipPath, payload.entries)
  }
  let disposed = false
  const dispose = async (): Promise<void> => {
    /* v8 ignore next -- guarded by single-flight wrapper */
    if (disposed) return
    disposed = true; try { await unlink(zipPath) } catch (_alreadyRemoved) { /* v8 ignore next */ }
  }
  return { zipPath, sizeBytes: written.sizeBytes, sha256: written.sha256, manifest: payload.manifest, dispose }
}
