import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DiagnosticLogInput } from '@deepseek-ai/dsh-host-diagnostics'
import { afterEach, describe, expect, it } from 'vitest'
import {
  attachMainProcessErrorLogging, DesktopFileLogger, exportDiagnosticsBundleToFile,
  isValidRendererLogSender, parseRendererLogEntry,
} from '../src/file-logger.ts'

const tempDirs: string[] = []
const mkTmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'dsh-desktop-log-')); tempDirs.push(d); return d }
afterEach(() => { for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

describe('Desktop diagnostics helpers and DesktopFileLogger', () => {
  it('validates renderer payloads, checks IPC sender origin, and observes uncaughtExceptionMonitor non-fatally', () => {
    expect([parseRendererLogEntry(null), parseRendererLogEntry([]), parseRendererLogEntry({ level: 'fatal', msg: 'x' }), parseRendererLogEntry({ level: 'error', msg: '  ' })]).toEqual([undefined, undefined, undefined, undefined])
    expect(parseRendererLogEntry({ level: 'error', module: ' ui ', event: ' err ', msg: 'crash', sessionId: 's1', data: { code: 500 }, error: { name: 'TypeError', message: 'oops', stack: 'at x' } }))
      .toEqual({ level: 'error', module: 'ui', event: 'err', msg: 'crash', sessionId: 's1', data: { code: 500 }, error: { name: 'TypeError', message: 'oops', stack: 'at x' } })
    expect(parseRendererLogEntry({ level: 'warn', msg: 'big', data: { b: 'x'.repeat(20_000) } })?.data).toMatchObject({ truncated: true })
    const circ: Record<string, unknown> = {}; circ.self = circ
    expect(parseRendererLogEntry({ level: 'warn', msg: 'c', data: circ })?.data).toEqual({ truncated: true })

    const [mf, evil] = [{ url: 'dsh://app/index.html' }, { url: 'https://evil.example/page' }]
    const [wc, evilWc] = [{ mainFrame: mf }, { mainFrame: evil }]
    const live = { isDestroyed: () => false, webContents: wc }
    expect(isValidRendererLogSender({ sender: wc, senderFrame: mf }, live, 'dsh')).toBe(true)
    expect([
      isValidRendererLogSender({ sender: wc, senderFrame: mf }, undefined, 'dsh'),
      isValidRendererLogSender({ sender: wc, senderFrame: mf }, { isDestroyed: () => true, webContents: wc }, 'dsh'),
      isValidRendererLogSender({ sender: {}, senderFrame: mf }, live, 'dsh'),
      isValidRendererLogSender({ sender: wc, senderFrame: null }, live, 'dsh'),
      isValidRendererLogSender({ sender: evilWc, senderFrame: evil }, { isDestroyed: () => false, webContents: evilWc }, 'dsh'),
    ]).toEqual([false, false, false, false, false])

    const [fakeProc, entries]: [EventEmitter, DiagnosticLogInput[]] = [new EventEmitter(), []]
    const dispose = attachMainProcessErrorLogging({ log: (e) => { entries.push(e) } }, fakeProc)
    expect([fakeProc.listenerCount('uncaughtException'), fakeProc.listenerCount('unhandledRejection')]).toEqual([0, 0])
    fakeProc.emit('uncaughtExceptionMonitor', new Error('epipe boom'), 'uncaughtException')
    fakeProc.emit('uncaughtExceptionMonitor', new Error('rejected promise'), 'unhandledRejection')
    dispose()
    expect(fakeProc.listenerCount('uncaughtExceptionMonitor')).toBe(0)
    expect(entries.map(e => e.event)).toEqual(['main.uncaught-exception', 'main.unhandled-rejection'])
  })

  it('exports ZIP atomically with AbortSignal, preserves existing target on error, and rate-limits renderer storms', async () => {
    const [dir, targetPath] = [mkTmp(), join(mkTmp(), 'existing.zip')]
    writeFileSync(targetPath, 'original-user-file')
    const logged: DiagnosticLogInput[] = []
    const loggerSink = { log: (e: DiagnosticLogInput) => { logged.push(e) } }
    const failHttp = await exportDiagnosticsBundleToFile({ hostUrl: 'http://127.0.0.1:4321', hostFetch: async () => new Response('nope', { status: 500 }), targetPath, rawOptions: { windowHours: 24, sessionId: ' s1 ', includeSession: false }, logger: loggerSink })
    expect(failHttp.error).toContain('HTTP 500'); expect(readFileSync(targetPath, 'utf8')).toBe('original-user-file')
    const badStream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.error(new Error('stream aborted')) } })
    const failStream = await exportDiagnosticsBundleToFile({ hostUrl: 'http://127.0.0.1:4321', hostFetch: async () => new Response(badStream, { status: 200 }), targetPath, rawOptions: {}, logger: loggerSink })
    expect(failStream.error).toContain('stream aborted'); expect(readFileSync(targetPath, 'utf8')).toBe('original-user-file')
    let sawSignal = false
    const ok = await exportDiagnosticsBundleToFile({ hostUrl: 'http://127.0.0.1:4321', hostFetch: async (_u, init) => { sawSignal = init?.signal instanceof AbortSignal; return new Response(new Uint8Array([80, 75, 5, 6])) }, targetPath, rawOptions: { windowHours: 12, includeSession: false }, logger: loggerSink })
    expect(sawSignal).toBe(true); expect(ok).toEqual({ canceled: false, filePath: targetPath, sizeBytes: 4 })
    expect(logged.some(e => e.event === 'diagnostics.export.completed')).toBe(true)

    let now = new Date(2026, 3, 21, 14, 0, 0, 0)
    const logger = new DesktopFileLogger({ logsDir: dir, rendererRateLimitMax: 2, rendererRateLimitWindowMs: 5_000, now: () => now })
    logger.writeRuntimeEnv({ appName: 'TP Cowork', appVersion: '2.0.0', dshVersion: '0.2.1', electronVersion: '43.0.0', chromeVersion: '136.0.0', nodeVersion: '22.19.0', locale: 'zh-CN' })
    expect((JSON.parse(readFileSync(join(dir, 'runtime-env.json'), 'utf8')) as Record<string, unknown>).app).toEqual({ name: 'TP Cowork', version: '2.0.0', dshVersion: '0.2.1' })
    logger.log({ level: 'error', process: 'main', module: 'boot', msg: 'main Bearer secret12345678' })
    expect([logger.logRendererEvent({ level: 'error', msg: 'e1' }), logger.logRendererEvent({ level: 'warn', msg: 'w2' }), logger.logRendererEvent({ level: 'warn', msg: 'drop3' })]).toEqual([true, true, false])
    now = new Date(now.getTime() + 6_000); expect(logger.logRendererEvent({ level: 'info', msg: 'ok4' })).toBe(true)

    const [fc, errs]: [EventEmitter, string[]] = [new EventEmitter(), []]
    logger.attachWebContents({ on: (ev: string, fn: (...args: never[]) => void) => fc.on(ev, (...a: unknown[]) => { Reflect.apply(fn, undefined, a) }) }, 'main-window', (l) => { errs.push(l) })
    fc.emit('console-message', { level: 'info', message: 'skip', sourceId: 'http://app', lineNumber: 1 })
    fc.emit('console-message', { level: 'warning', message: 'rw', sourceId: 'http://app?token=sec', lineNumber: 12 })
    fc.emit('console-message', { level: 'error', message: 're', sourceId: 'http://app', lineNumber: 34 })
    fc.emit('console-message', { level: 'error', message: 'dropped-console', sourceId: 'http://app', lineNumber: 35 })
    now = new Date(now.getTime() + 6_000); fc.emit('console-message', { level: 'warning', message: 'after-win', sourceId: 'http://app', lineNumber: 36 })
    fc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 139 }); fc.emit('unresponsive')
    fc.emit('did-fail-load', {}, -3, 'ABORTED', 'http://app', true)
    fc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'http://app?api_key=abc', true)
    fc.emit('preload-error', {}, '/app/preload.cjs', new Error('preload boom')); logger.dispose()

    expect(readFileSync(join(dir, 'main-2026-04-21.jsonl'), 'utf8')).toContain('Bearer [REDACTED]')
    const rLog = readFileSync(join(dir, 'renderer-2026-04-21.jsonl'), 'utf8')
    expect(rLog).toContain('renderer.log.throttled'); expect(rLog).toContain('renderer.console.throttled')
    expect(rLog).not.toContain('dropped-console'); expect(rLog).toContain('api_key=[REDACTED]')
    expect(rLog).toContain('renderer.preload-error'); expect(errs).toHaveLength(2)
  })
})
