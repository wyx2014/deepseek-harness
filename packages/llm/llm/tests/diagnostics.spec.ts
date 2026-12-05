import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import LlmRuntime, {
  extractLlmRequestId, LlmAdapter, sanitizeLlmEndpointUrl, type GenerateOptions, type StreamChunk,
} from '../src/index.ts'

describe('LlmRuntime diagnostics helpers and testModel logging', () => {
  it('sanitizes endpoint URLs, extracts request ids, and logs testModel outcomes', async () => {
    expect([sanitizeLlmEndpointUrl(undefined), sanitizeLlmEndpointUrl(''), sanitizeLlmEndpointUrl('not-a-url')]).toEqual([undefined, undefined, 'not-a-url'])
    expect(sanitizeLlmEndpointUrl('https://u:p@api.example.com/v1?api_key=sec&model=chat')).toBe('https://***@api.example.com/v1?api_key=%5BREDACTED%5D&model=chat')
    expect([sanitizeLlmEndpointUrl('https://api.example.com/v1'), extractLlmRequestId(new Headers({ 'cf-ray': 'ray-9' })), extractLlmRequestId(new Headers())]).toEqual(['https://api.example.com/v1', 'ray-9', undefined])

    const [ctx, logs]: [Context, Array<Record<string, unknown>>] = [new Context(), []]
    ctx.provide('diagnostics'); ctx.set('diagnostics', { log: (e: Record<string, unknown>) => { logs.push(e) } })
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
    mode = 'error'; expect(await ctx.llm.testModel('fake', 'm1', signal)).toEqual({ ok: false, message: 'bad key' })
    mode = 'empty'; expect(await ctx.llm.testModel('fake', 'm1', signal)).toMatchObject({ ok: false })
    mode = 'throw'; expect(await ctx.llm.testModel('fake', 'm1', signal)).toEqual({ ok: false, message: 'boom' })
    expect(logs.some(e => e.event === 'llm.test-model.start')).toBe(true)
    expect(logs.some(e => e.event === 'llm.test-model.completed')).toBe(true)
    expect(logs.filter(e => e.event === 'llm.test-model.failed')).toHaveLength(3)
    await fiber.dispose()
  })
})
