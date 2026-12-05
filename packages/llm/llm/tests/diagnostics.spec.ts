import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import LlmRuntime, {
  extractLlmRequestId,
  LlmAdapter,
  logLlmDiagnostic,
  sanitizeLlmEndpointUrl,
  sanitizeLlmErrorBody,
  type GenerateOptions,
  type StreamChunk,
} from '../src/index.ts'

describe('LlmRuntime diagnostics helpers and testModel logging', () => {
  it('sanitizes endpoint URLs, redacts error bodies, extracts request ids, and logs via ctx.logger', async () => {
    expect([sanitizeLlmEndpointUrl(undefined), sanitizeLlmEndpointUrl(''), sanitizeLlmEndpointUrl('not-a-url')]).toEqual([undefined, undefined, 'not-a-url'])
    expect(sanitizeLlmEndpointUrl('https://u:p@api.example.com/v1?api_key=sec&model=chat')).toBe('https://***@api.example.com/v1?api_key=%5BREDACTED%5D&model=chat')
    expect(sanitizeLlmEndpointUrl('https://api.example.com/v1')).toBe('https://api.example.com/v1')
    expect([extractLlmRequestId(new Headers({ 'cf-ray': 'ray-9' })), extractLlmRequestId(new Headers())]).toEqual(['ray-9', undefined])
    expect(sanitizeLlmErrorBody('   ')).toBeUndefined()
    expect(sanitizeLlmErrorBody('Bearer secretToken12345 sk-abcdefghijkl1234 https://gw.example/v1?token=abc')).toBe('[REDACTED] [REDACTED] https://gw.example/v1?[REDACTED]')
    expect(sanitizeLlmErrorBody('x'.repeat(600))?.endsWith('...[truncated]')).toBe(true)

    const ctx = new Context()
    const entries: Array<{ type: string; msg: string; detail: Record<string, unknown> }> = []
    ctx.logger.exporter({
      levels: { default: LoggerLevel.WARN },
      export: (message) => {
        entries.push({ type: message.type, msg: String(message.args[0]), detail: message.args[1] as Record<string, unknown> })
      },
    })

    const deepCause = Object.assign(new Error('root sk-abcdefghijkl1234'), { code: 503, errno: -54, syscall: 'read', status: 502 })
    const stackless = Object.assign(new Error('mid', { cause: new Error('inner', { cause: new Error('leaf', { cause: deepCause }) }) }), { code: 'ECONNRESET' })
    delete stackless.stack
    logLlmDiagnostic(ctx, { level: 'error', event: 'llm.test', msg: 'deep error', sessionId: 's1', requestId: 'r1', durationMs: 12, error: stackless })
    logLlmDiagnostic(ctx, { level: 'warn', event: 'llm.test', msg: 'non-error', error: 'raw Bearer secretToken12345' })
    logLlmDiagnostic(ctx, { level: 'error', event: 'llm.test', msg: 'direct cause', error: deepCause })
    expect(entries[0]).toMatchObject({
      type: 'error',
      detail: { sessionId: 's1', requestId: 'r1', durationMs: 12, error: { name: 'Error', code: 'ECONNRESET' } },
    })
    expect(entries[1]).toMatchObject({ type: 'warn', detail: { error: { message: 'raw [REDACTED]' } } })
    expect(entries[2]?.detail.error).toMatchObject({ code: 503, errno: -54, syscall: 'read', status: 502, message: 'root [REDACTED]' })

    entries.length = 0
    const fiber = await ctx.plugin(LlmRuntime)
    let mode: 'ok' | 'error' | 'empty' | 'throw' = 'ok'
    class FakeAdapter extends LlmAdapter {
      async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (mode === 'throw') throw new Error('boom')
        yield { type: 'text-delta', index: 0, text: 'OK' }
        if (mode === 'ok') yield { type: 'finish', reason: { kind: 'stop' } }
        else if (mode === 'error') yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad key' } } }
      }
    }
    ctx.llm.registerAdapter(['fake'], new FakeAdapter())
    const signal = new AbortController().signal
    expect(await ctx.llm.testModel('fake', 'm1', signal)).toEqual({ ok: true, message: '连接成功' })
    expect(entries).toHaveLength(0)
    mode = 'error'; expect(await ctx.llm.testModel('fake', 'm1', signal)).toEqual({ ok: false, message: 'bad key' })
    mode = 'empty'; expect(await ctx.llm.testModel('fake', 'm1', signal)).toMatchObject({ ok: false })
    expect(await ctx.llm.testModel('unknown-provider', 'm1', signal)).toMatchObject({ ok: false })
    const aborted = new AbortController(); aborted.abort()
    expect(await ctx.llm.testModel('unknown-provider', 'm1', aborted.signal)).toEqual({ ok: false, message: '连接测试已取消或超时' })
    const origResolve = ctx.llm.resolveModelInfo.bind(ctx.llm)
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- exercise non-Error rejection fallback
    ctx.llm.resolveModelInfo = () => Promise.reject('non-error')
    expect(await ctx.llm.testModel('fake', 'm1', signal)).toEqual({ ok: false, message: '连接失败' })
    ctx.llm.resolveModelInfo = origResolve
    expect(entries.filter(e => e.msg.startsWith('llm.test-model.failed:'))).toHaveLength(5)
    expect(entries.map(e => e.type)).toEqual(['warn', 'warn', 'error', 'error', 'error'])
    await fiber.dispose()
  })
})
