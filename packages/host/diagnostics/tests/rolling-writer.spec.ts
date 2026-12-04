import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  normalizeDiagnosticEntry,
  normalizeModuleName,
  RollingJsonlWriter,
} from '../src/rolling-writer.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-diag-writer-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

describe('normalizeModuleName and normalizeDiagnosticEntry', () => {
  it('normalizes module names to lowercase kebab-case and falls back to unknown', () => {
    expect(normalizeModuleName('LLM / Pi_Ai')).toBe('llm-pi-ai')
    expect(normalizeModuleName('   ---   ')).toBe('unknown')
  })

  it('normalizes fields, redacts secrets, and bounds durations', () => {
    const entry = normalizeDiagnosticEntry({
      level: 'error',
      module: 'LLM',
      event: 'llm.failed api_key=abc',
      msg: 'Authorization: Bearer supersecrettoken1234',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      requestId: 'req-1',
      traceId: 'trace-1',
      durationMs: 123.6,
      data: { apiKey: 'sk-1234567890abcdef', httpStatus: 502 },
      error: new Error('boom'),
    }, 'host', 16_384, new Date(2026, 3, 21, 10, 0, 0, 0))

    expect(entry.process).toBe('host')
    expect(entry.module).toBe('llm')
    expect(entry.event).toBe('llm.failed api_key=[REDACTED]')
    expect(entry.msg).toBe('Authorization: Bearer [REDACTED]')
    expect(entry.durationMs).toBe(124)
    expect(entry.data).toEqual({ apiKey: '[REDACTED]', httpStatus: 502 })
    expect(entry.error?.message).toBe('boom')
  })
})

describe('RollingJsonlWriter', () => {
  it('writes daily JSONL files per lane with 0o600 permissions and switches files across days', () => {
    const dir = makeTempDir()
    let current = new Date(2026, 3, 20, 23, 59, 0, 0)
    const writer = new RollingJsonlWriter({
      dir,
      defaultProcess: 'host',
      managedPrefixes: ['host', 'mcp'],
      now: () => current,
    })

    writer.write({ level: 'info', module: 'boot', msg: 'day 1 host' })
    writer.write({ level: 'warn', process: 'mcp', module: 'mcp', msg: 'day 1 mcp' })

    current = new Date(2026, 3, 21, 0, 1, 0, 0)
    writer.write({ level: 'info', module: 'boot', msg: 'day 2 host' })
    writer.dispose()
    // Writing after dispose is a safe no-op.
    writer.write({ level: 'error', module: 'boot', msg: 'ignored after dispose' })

    const hostDay1 = join(dir, 'host-2026-04-20.jsonl')
    const mcpDay1 = join(dir, 'mcp-2026-04-20.jsonl')
    const hostDay2 = join(dir, 'host-2026-04-21.jsonl')

    expect(existsSync(hostDay1)).toBe(true)
    expect(existsSync(mcpDay1)).toBe(true)
    expect(existsSync(hostDay2)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(hostDay1).mode & 0o777).toBe(0o600)
    }
    expect(readFileSync(hostDay2, 'utf8')).not.toContain('ignored after dispose')
    expect(JSON.parse(readFileSync(mcpDay1, 'utf8').trim())).toMatchObject({
      process: 'mcp',
      module: 'mcp',
      msg: 'day 1 mcp',
    })
  })

  it('rotates daily files into .1/.2 when exceeding maxFileBytes and enforces retentionDays and maxTotalBytes', () => {
    const dir = makeTempDir()
    // Seed an expired file, an unmanaged prefix file, a directory matching the pattern,
    // an invalid-date managed file, and multi-day files to exercise every sort and prune branch.
    writeFileSync(join(dir, 'host-2026-04-01.jsonl'), '{"msg":"ancient"}\n')
    writeFileSync(join(dir, 'other-2026-04-01.jsonl'), '{"msg":"unmanaged"}\n')
    mkdirSync(join(dir, 'host-2026-04-19.jsonl'))
    const invalidDatePath = join(dir, 'host-2026-99-99.jsonl')
    writeFileSync(invalidDatePath, '{"msg":"bad-date"}\n')
    const oldMtime = new Date(2026, 3, 1, 0, 0, 0)
    utimesSync(invalidDatePath, oldMtime, oldMtime)
    writeFileSync(join(dir, 'host-2026-04-20.jsonl'), 'a'.repeat(500))
    writeFileSync(join(dir, 'mcp-2026-04-20.jsonl'), 'b'.repeat(500))
    writeFileSync(join(dir, 'runtime-env.json'), '{"keep":true}\n')

    let current = new Date(2026, 3, 21, 12, 0, 0, 0)
    const writer = new RollingJsonlWriter({
      dir,
      defaultProcess: 'host',
      managedPrefixes: ['host', 'mcp'],
      maxFileBytes: 300,
      maxTotalBytes: 600,
      retentionDays: 7,
      now: () => current,
    })

    // Expired files pruned at startup; unrelated & unmanaged files kept.
    expect(existsSync(join(dir, 'host-2026-04-01.jsonl'))).toBe(false)
    expect(existsSync(invalidDatePath)).toBe(false)
    expect(existsSync(join(dir, 'other-2026-04-01.jsonl'))).toBe(true)
    expect(existsSync(join(dir, 'runtime-env.json'))).toBe(true)

    for (let i = 0; i < 8; i += 1) {
      writer.write({ level: 'info', module: 'flood', msg: `entry-${String(i)}-${'x'.repeat(160)}` })
    }
    // Keep active file intact even when a single active file exceeds maxTotalBytes.
    writer.write({ level: 'info', module: 'flood', msg: 'z'.repeat(700) })
    // Advance clock past periodic prune interval and write one more line.
    current = new Date(current.getTime() + 120_000)
    writer.write({ level: 'info', module: 'flood', msg: 'after-interval' })
    writer.prune(false)
    writer.dispose()

    // Keep 3 rotations (.1, .2, .3) before pruning kicks in so existingRotations.sort compares multiple indices.
    const rotDir = makeTempDir()
    const rotWriter = new RollingJsonlWriter({
      dir: rotDir,
      defaultProcess: 'host',
      maxFileBytes: 150,
      maxTotalBytes: 100_000,
      now: () => current,
    })
    for (let i = 0; i < 4; i += 1) {
      rotWriter.write({ level: 'info', module: 'rot', msg: `rot-${String(i)}-${'y'.repeat(120)}` })
    }
    rotWriter.dispose()
    expect(readdirSync(rotDir).filter(name => name.startsWith('host-2026-04-21.jsonl.'))).toHaveLength(3)

    const names = readdirSync(dir)
    expect(names).toContain('runtime-env.json')
    expect(names).toContain('host-2026-04-21.jsonl')
    expect(existsSync(join(dir, 'host-2026-04-20.jsonl'))).toBe(false)
  })

  it('handles write errors gracefully without throwing to callers', () => {
    const dir = makeTempDir()
    const blockedPath = join(dir, 'not-a-dir')
    writeFileSync(blockedPath, 'blocker')
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    const writer = new RollingJsonlWriter({
      dir: blockedPath,
      defaultProcess: 'host',
    })
    expect(() => {
      writer.write({ level: 'error', module: 'test', msg: 'first error' })
      writer.write({ level: 'error', module: 'test', msg: 'second error' })
    }).not.toThrow()
    expect(stderrSpy).toHaveBeenCalledTimes(1)
    writer.dispose()
  })
})
