import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopFileLogger, parseRendererLogEntry } from '../src/file-logger.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desktop-logger-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('parseRendererLogEntry', () => {
  it('validates untrusted renderer payloads and rejects malformed records', () => {
    expect(parseRendererLogEntry(null)).toBeUndefined()
    expect(parseRendererLogEntry([])).toBeUndefined()
    expect(parseRendererLogEntry({ level: 'fatal', msg: 'bad' })).toBeUndefined()
    expect(parseRendererLogEntry({ level: 'error', msg: '   ' })).toBeUndefined()
    expect(parseRendererLogEntry({
      level: 'error',
      module: ' ui ',
      event: ' window.onerror ',
      msg: 'Uncaught crash',
      sessionId: 'sess-1',
      data: { code: 500 },
      error: { name: 'TypeError', message: 'oops', stack: 'at x' },
    })).toEqual({
      level: 'error',
      module: 'ui',
      event: 'window.onerror',
      msg: 'Uncaught crash',
      sessionId: 'sess-1',
      data: { code: 500 },
      error: { name: 'TypeError', message: 'oops', stack: 'at x' },
    })
  })
})

describe('DesktopFileLogger', () => {
  it('writes main/renderer JSONL logs, runtime-env.json, updater logs, and rate-limits renderer storms', () => {
    const dir = makeTempDir()
    let now = new Date(2026, 3, 21, 14, 0, 0, 0)
    const logger = new DesktopFileLogger({
      logsDir: dir,
      rendererRateLimitMax: 2,
      rendererRateLimitWindowMs: 5_000,
      now: () => now,
    })

    logger.writeRuntimeEnv({
      appName: 'TP Cowork',
      appVersion: '2.0.0',
      dshVersion: '0.2.1',
      electronVersion: '43.0.0',
      chromeVersion: '136.0.0',
      nodeVersion: '22.19.0',
      locale: 'zh-CN',
    })
    const runtimeEnv = JSON.parse(readFileSync(join(dir, 'runtime-env.json'), 'utf8')) as Record<string, unknown>
    expect(runtimeEnv.app).toEqual({ name: 'TP Cowork', version: '2.0.0', dshVersion: '0.2.1' })

    const updater = logger.createUpdaterLogger()
    updater.info('checking updates')
    updater.warn('slow mirror')
    updater.error(new Error('update failed Bearer secret12345678'))
    updater.debug?.('debug details')

    expect(logger.logRendererEvent({ level: 'error', msg: 'err 1' })).toBe(true)
    expect(logger.logRendererEvent({ level: 'warn', msg: 'warn 2' })).toBe(true)
    expect(logger.logRendererEvent({ level: 'warn', msg: 'dropped 3' })).toBe(false)

    // Advance past rate-limit window so suppression summary emits.
    now = new Date(now.getTime() + 6_000)
    expect(logger.logRendererEvent({ level: 'info', msg: 'accepted 4' })).toBe(true)

    const fakeContents = new EventEmitter()
    const consoleErrors: string[] = []
    logger.attachWebContents(
      {
        on: (event: string, listener: (...args: never[]) => void) =>
          fakeContents.on(event, (...args: unknown[]) => { Reflect.apply(listener, undefined, args) }),
      },
      'main-window',
      line => consoleErrors.push(line),
    )

    fakeContents.emit('console-message', { level: 'info', message: 'ignored info', sourceId: 'http://app', lineNumber: 1 })
    fakeContents.emit('console-message', { level: 'warning', message: 'renderer warn', sourceId: 'http://app/a?token=sec', lineNumber: 12 })
    fakeContents.emit('console-message', { level: 'error', message: 'renderer err', sourceId: 'http://app/b', lineNumber: 34 })
    fakeContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 139 })
    fakeContents.emit('unresponsive')
    fakeContents.emit('did-fail-load', {}, -3, 'ABORTED', 'http://app', true)
    fakeContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'http://app?api_key=abc', true)
    fakeContents.emit('preload-error', {}, '/app/preload.cjs', new Error('preload boom'))

    logger.dispose()

    const mainLog = readFileSync(join(dir, 'main-2026-04-21.jsonl'), 'utf8')
    expect(mainLog).toContain('checking updates')
    expect(mainLog).toContain('Bearer [REDACTED]')
    expect(mainLog).not.toContain('secret12345678')

    const rendererLog = readFileSync(join(dir, 'renderer-2026-04-21.jsonl'), 'utf8')
    expect(rendererLog).toContain('renderer.log.throttled')
    expect(rendererLog).toContain('renderer warn')
    expect(rendererLog).toContain('renderer err')
    expect(rendererLog).not.toContain('ignored info')
    expect(rendererLog).toContain('renderer.process-gone')
    expect(rendererLog).toContain('renderer.unresponsive')
    expect(rendererLog).toContain('ERR_NAME_NOT_RESOLVED')
    expect(rendererLog).toContain('api_key=[REDACTED]')
    expect(rendererLog).toContain('preload boom')
    expect(consoleErrors).toEqual(['http://app/b:34 renderer err'])
  })
})
