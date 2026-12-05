import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeDiagnosticEntry, normalizeModuleName, RollingJsonlWriter } from '../src/rolling-writer.ts'

const tempDirs: string[] = []
const mkTmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'dsh-diag-w-')); tempDirs.push(d); return d }
afterEach(() => { for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true }); vi.restoreAllMocks() })

describe('RollingJsonlWriter', () => {
  it('normalizes entries, rotates, prunes by age/size, reopens on external rotation, and applies live reconfigure()', () => {
    expect([normalizeModuleName('LLM / Pi_Ai'), normalizeModuleName(' --- ')]).toEqual(['llm-pi-ai', 'unknown'])
    expect(normalizeDiagnosticEntry({
      level: 'error', module: 'LLM', event: 'llm.failed api_key=abc', msg: 'Bearer supersecrettoken1234',
      sessionId: 's1', turnId: 't1', requestId: 'r1', traceId: 'tr1', durationMs: 123.6,
      data: { apiKey: 'sk-1234567890abcdef', httpStatus: 502 }, error: new Error('boom'),
    }, 'host', 16_384, new Date(2026, 3, 21, 10, 0, 0, 0))).toMatchObject({ process: 'host', module: 'llm', durationMs: 124, data: { apiKey: '[REDACTED]', httpStatus: 502 } })

    const dir = mkTmp()
    writeFileSync(join(dir, 'host-2026-04-01.jsonl'), '{"msg":"ancient"}\n')
    writeFileSync(join(dir, 'other-2026-04-01.jsonl'), '{"msg":"unmanaged"}\n')
    mkdirSync(join(dir, 'host-2026-04-19.jsonl'))
    const badDate = join(dir, 'host-2026-99-99.jsonl')
    writeFileSync(badDate, '{"msg":"bad"}\n'); utimesSync(badDate, new Date(2026, 3, 1), new Date(2026, 3, 1))
    writeFileSync(join(dir, 'host-2026-04-20.jsonl'), 'a'.repeat(500)); writeFileSync(join(dir, 'main-2026-04-20.jsonl'), 'b'.repeat(500))
    writeFileSync(join(dir, 'runtime-env.json'), '{"keep":true}\n')

    let current = new Date(2026, 3, 21, 12, 0, 0, 0)
    const writer = new RollingJsonlWriter({ dir, defaultProcess: 'host', managedPrefixes: ['host', 'main'], maxFileBytes: 300, maxTotalBytes: 600, retentionDays: 7, now: () => current })
    expect([existsSync(join(dir, 'host-2026-04-01.jsonl')), existsSync(badDate), existsSync(join(dir, 'other-2026-04-01.jsonl'))]).toEqual([false, false, true])

    writer.write({ level: 'info', module: 'boot', msg: 'initial' })
    const active = join(dir, 'host-2026-04-21.jsonl')
    if (process.platform !== 'win32') expect(statSync(active).mode & 0o777).toBe(0o600)
    renameSync(active, `${active}.9`); writeFileSync(active, '')
    writer.write({ level: 'info', module: 'boot', msg: 'after-inode-change' })
    expect(readFileSync(active, 'utf8')).toContain('after-inode-change')

    for (let i = 0; i < 6; i += 1) writer.write({ level: 'info', module: 'flood', msg: `entry-${String(i)}-${'x'.repeat(160)}` })
    writer.write({ level: 'info', module: 'flood', msg: 'z'.repeat(700) })
    current = new Date(current.getTime() + 120_000)
    writer.write({ level: 'info', module: 'flood', msg: 'after-interval' }); writer.prune(false)

    writeFileSync(join(dir, 'host-2026-04-18.jsonl'), '3-days-old\n')
    writer.reconfigure({ maxFileBytes: 200, maxTotalBytes: 400, retentionDays: 1, maxEntryChars: 16 })
    expect(existsSync(join(dir, 'host-2026-04-18.jsonl'))).toBe(false)
    writer.write({ level: 'info', module: 'reconf', msg: '0123456789abcdefghijklmnopqrstuvwxyz' }); writer.reconfigure({})
    current = new Date(2026, 3, 22, 0, 1, 0, 0)
    writer.write({ level: 'info', module: 'boot', msg: 'day-2' }); writer.dispose()
    writer.write({ level: 'error', module: 'boot', msg: 'after-dispose' })
    expect(readFileSync(active, 'utf8')).toContain('0123456789abcdef...[truncated]')
    expect(readFileSync(join(dir, 'host-2026-04-22.jsonl'), 'utf8')).not.toContain('after-dispose')
    expect(readdirSync(dir)).toContain('runtime-env.json')

    const rotDir = mkTmp()
    const rot = new RollingJsonlWriter({ dir: rotDir, defaultProcess: 'host', maxFileBytes: 150, maxTotalBytes: 100_000, now: () => current })
    for (let i = 0; i < 4; i += 1) rot.write({ level: 'info', module: 'r', msg: `r-${String(i)}-${'y'.repeat(120)}` })
    rot.dispose(); expect(readdirSync(rotDir).filter(n => n.startsWith('host-2026-04-22.jsonl.'))).toHaveLength(3)

    const blocked = join(mkTmp(), 'file'); writeFileSync(blocked, 'x')
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const errWriter = new RollingJsonlWriter({ dir: blocked, defaultProcess: 'host' })
    errWriter.write({ level: 'error', module: 't', msg: 'first' }); errWriter.write({ level: 'error', module: 't', msg: 'second' })
    expect(stderrSpy).toHaveBeenCalledTimes(1); errWriter.dispose()
  })
})
