import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  attachCordisFileExporter,
  BOOT_LOG_BUFFER_SYMBOL,
  installStderrCapture,
  resolveCordisLoggerThreshold,
} from '../src/cordis-bridge.ts'
import type { DiagnosticLogInput } from '../src/types.ts'

describe('cordis-bridge', () => {
  it('sets explicit Cordis exporter threshold to capture ERROR(0), INFO(1), WARN(2), and optionally DEBUG(3)', () => {
    expect(resolveCordisLoggerThreshold('warn')).toBe(LoggerLevel.WARN)
    expect(resolveCordisLoggerThreshold('debug')).toBe(LoggerLevel.DEBUG)
  })

  it('captures ctx.logger.warn without dropping under Cordis INFO(1) < WARN(2) and replays boot buffers without duplicates', () => {
    const ctx = new Context()
    const captured: DiagnosticLogInput[] = []

    // Emit a pre-exporter info record into ctx.logger.buffer and simulate app-boot's pre-startup warn buffer
    // (Cordis's built-in buffer omits WARN(2), so app-boot retains pre-startup warnings via BOOT_LOG_BUFFER_SYMBOL).
    ctx.logger('boot-test').info('preboot info')
    ctx.logger('').info('nameless logger info')
    ctx.logger.buffer.push({
      sn: -10,
      ts: Date.now() - 100,
      name: 'buffered-debug',
      type: 'debug',
      level: LoggerLevel.DEBUG,
      args: ['buffered debug filtered by warn threshold'],
    })
    Reflect.set(ctx, BOOT_LOG_BUFFER_SYMBOL, [
      { sn: -3, ts: Date.now() - 60, name: undefined, type: 'warn', level: LoggerLevel.WARN, args: ['nameless boot warning'] },
      { sn: -2, ts: Date.now() - 50, name: 'early', type: 'warn', level: LoggerLevel.WARN, args: ['early boot warning'] },
      { sn: -1, ts: Date.now() - 25, name: 'early', type: 'debug', level: LoggerLevel.DEBUG, args: ['early debug skipped'] },
      { invalid: true },
    ])

    const dispose = attachCordisFileExporter(ctx, entry => captured.push(entry))
    ctx.logger('llm-pi-ai').warn('live warning from plugin')
    ctx.logger('llm-pi-ai').error(new Error('live boom'))
    ctx.logger('llm-pi-ai').debug('debug ignored at warn threshold')
    dispose()

    expect(captured.some(entry => entry.module === 'boot' && entry.msg.includes('nameless boot warning'))).toBe(true)
    expect(captured.some(entry => entry.module === 'cordis' && entry.msg.includes('nameless logger info'))).toBe(true)
    expect(captured.some(entry => entry.level === 'warn' && entry.msg.includes('early boot warning'))).toBe(true)
    expect(captured.some(entry => entry.level === 'info' && entry.msg.includes('preboot info'))).toBe(true)
    expect(captured.some(entry => entry.level === 'warn' && entry.msg.includes('live warning from plugin'))).toBe(true)
    expect(captured.some(entry => entry.level === 'error' && entry.error instanceof Error)).toBe(true)
    expect(captured.some(entry => entry.level === 'debug')).toBe(false)

    // Re-attaching with the same exportedSns set does not duplicate previously replayed records.
    const exportedSns = new Set<number>()
    const deduped: DiagnosticLogInput[] = []
    const d1 = attachCordisFileExporter(ctx, entry => deduped.push(entry), { level: 'debug', exportedSns })
    const countAfterFirst = deduped.length
    const d2 = attachCordisFileExporter(ctx, entry => deduped.push(entry), { level: 'debug', exportedSns })
    expect(deduped.length).toBe(countAfterFirst)
    d2()
    d1()
  })

  it('captures stderr lines with secret redaction, callback forwarding, long-line flushing, and clean restore', () => {
    const written: string[] = []
    const captured: string[] = []
    const originalWrite = ((
      chunk: string | Uint8Array,
      encOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ) => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      if (typeof encOrCb === 'function') encOrCb(null)
      else if (typeof cb === 'function') cb(null)
      return true
    }) as NodeJS.WriteStream['write']
    const fakeStream = { write: originalWrite }

    const dispose = installStderrCapture(fakeStream, (line) => {
      captured.push(line)
      // Re-entrant writes while inside onLine must pass through without recursion.
      fakeStream.write('reentrant-ignored\n')
    })

    let cb1Called = false
    let cb2Called = false
    fakeStream.write('partial ')
    fakeStream.write('Authorization: Bearer secretvalue123456\r\n', () => { cb1Called = true })
    fakeStream.write(Buffer.from('   \n'), 'utf8', () => { cb2Called = true })
    fakeStream.write('x'.repeat(70 * 1024))
    fakeStream.write('trailing-without-newline')

    dispose()
    // Second dispose is a no-op and original write is restored.
    dispose()
    expect(fakeStream.write).toBe(originalWrite)
    expect(cb1Called).toBe(true)
    expect(cb2Called).toBe(true)
    expect(captured).toContain('partial Authorization: Bearer [REDACTED]')
    expect(captured.some(line => line.length === 70 * 1024)).toBe(true)
    expect(captured).toContain('trailing-without-newline')
    expect(captured).not.toContain('reentrant-ignored')
    expect(written.length).toBeGreaterThanOrEqual(5)

    // Disposing when buffer is already empty and another wrapper replaced stream.write does not clobber the replacement.
    const cleanCaptured: string[] = []
    const disposeClean = installStderrCapture(fakeStream, line => cleanCaptured.push(line))
    fakeStream.write('clean-line\n')
    const replacementWrite = (() => true) as NodeJS.WriteStream['write']
    fakeStream.write = replacementWrite
    disposeClean()
    expect(cleanCaptured).toEqual(['clean-line'])
    expect(fakeStream.write).toBe(replacementWrite)
  })
})
