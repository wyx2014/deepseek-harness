import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { attachCordisFileExporter, installStderrCapture, resolveCordisLoggerThreshold } from '../src/cordis-bridge.ts'
import type { DiagnosticLogInput } from '../src/types.ts'

describe('cordis-bridge', () => {
  it('sets explicit Cordis exporter threshold and replays ctx.logger.buffer without duplicates', () => {
    expect([resolveCordisLoggerThreshold('warn'), resolveCordisLoggerThreshold('debug')]).toEqual([LoggerLevel.WARN, LoggerLevel.DEBUG])
    const [ctx, captured]: [Context, DiagnosticLogInput[]] = [new Context(), []]
    ctx.logger('boot-test').info('preboot info'); ctx.logger('').info('nameless')
    ctx.logger.buffer.push({ sn: -10, ts: Date.now() - 100, name: 'buf-debug', type: 'debug', level: LoggerLevel.DEBUG, args: ['ignored'] })
    const dispose = attachCordisFileExporter(ctx, (e) => { captured.push(e) })
    ctx.logger('llm-pi-ai').warn('live warning'); ctx.logger('llm-pi-ai').error(new Error('live boom')); ctx.logger('llm-pi-ai').debug('skip')
    dispose()
    expect(captured.some(e => e.module === 'runtime' && e.msg.includes('nameless'))).toBe(true)
    expect(captured.some(e => e.level === 'info' && e.msg.includes('preboot info'))).toBe(true)
    expect(captured.some(e => e.level === 'warn' && e.msg.includes('live warning'))).toBe(true)
    expect(captured.some(e => e.level === 'error' && e.error instanceof Error)).toBe(true)
    expect(captured.some(e => e.level === 'debug')).toBe(false)
    const [exportedSns, deduped]: [Set<number>, DiagnosticLogInput[]] = [new Set(), []]
    const d1 = attachCordisFileExporter(ctx, (e) => { deduped.push(e) }, { level: 'debug', exportedSns })
    const count = deduped.length
    const d2 = attachCordisFileExporter(ctx, (e) => { deduped.push(e) }, { level: 'debug', exportedSns })
    expect(deduped.length).toBe(count); d2(); d1()
  })

  it('captures stderr with redaction, callback forwarding, long-line flush, rate limiting, and clean restore', () => {
    vi.useFakeTimers()
    try {
      const captured: string[] = []
      const origWrite = ((
        _chunk: string | Uint8Array, encOrCb?: BufferEncoding | ((e?: Error | null) => void), cb?: (e?: Error | null) => void,
      ) => {
        if (typeof encOrCb === 'function') encOrCb(null)
        else if (typeof cb === 'function') cb(null)
        return true
      }) as NodeJS.WriteStream['write']
      const fakeStream = { write: origWrite }
      const dispose = installStderrCapture(fakeStream, (line) => { captured.push(line); fakeStream.write('reentrant-ignored\n') })
      let [cb1, cb2] = [false, false]
      fakeStream.write('partial '); fakeStream.write('Authorization: Bearer secretvalue123456\r\n', () => { cb1 = true })
      fakeStream.write(Buffer.from('   \n'), 'utf8', () => { cb2 = true }); fakeStream.write(Buffer.from('buf-no-enc\n'))
      fakeStream.write('x'.repeat(70 * 1024)); fakeStream.write('trailing-without-newline')
      dispose(); dispose()
      expect(fakeStream.write).toBe(origWrite); expect(cb1 && cb2).toBe(true)
      expect(captured).toContain('partial Authorization: Bearer [REDACTED]'); expect(captured).toContain('buf-no-enc')
      expect(captured.some(l => l.length === 70 * 1024)).toBe(true); expect(captured).toContain('trailing-without-newline')
      expect(captured).not.toContain('reentrant-ignored')

      const [limited, omittedCounts]: [string[], number[]] = [[], []]
      let fakeNow = 10_000
      const dLim = installStderrCapture(
        fakeStream, (l) => { limited.push(l) }, { maxLinesPerWindow: 3, windowMs: 10_000, now: () => fakeNow },
      )
      for (let i = 1; i <= 6; i += 1) fakeStream.write(`burst-${String(i)}\n`)
      expect(limited).toEqual(['burst-1', 'burst-2', 'burst-3'])
      fakeNow += 10_000; vi.advanceTimersByTime(10_000)
      expect(limited).toEqual(['burst-1', 'burst-2', 'burst-3', 'omitted 3 stderr lines'])
      for (let i = 1; i <= 5; i += 1) fakeStream.write(`next-${String(i)}\n`)
      fakeNow += 10_000; fakeStream.write('recovered\n')
      expect(limited).toContain('omitted 2 stderr lines'); expect(limited.at(-1)).toBe('recovered'); dLim()

      const dCb = installStderrCapture(
        fakeStream, () => {},
        { maxLinesPerWindow: 1, windowMs: 10_000, now: () => fakeNow, onOmitted: (c) => { omittedCounts.push(c) } },
      )
      fakeStream.write('one\ntwo\nthree\n')
      const repWrite = (() => true) as NodeJS.WriteStream['write']
      fakeStream.write = repWrite; dCb()
      expect(omittedCounts).toEqual([2]); expect(fakeStream.write).toBe(repWrite)
    } finally { vi.useRealTimers() }
  })
})
