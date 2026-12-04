import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import { DeepSeekAdapter } from '../src/adapter.ts'
import { resolveAdapterOptions } from '../src/config.ts'
import type { DeepSeekDiagnosticEvent } from '../src/types.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('DeepSeekAdapter diagnostic logging', () => {
  it('emits structured start, completed, and failed diagnostics with requestId and bounded error snippets', async () => {
    const events: DeepSeekDiagnosticEvent[] = []
    const sessionId = brandString<SessionId>('sess-ds-1')
    const baseOptions = {
      ...resolveAdapterOptions({ baseURL: 'https://api.deepseek.example/anthropic' }),
      baseURL: 'https://user:pass@api.deepseek.example/anthropic?api_key=secret',
    }

    const adapter = new DeepSeekAdapter({
      options: () => baseOptions,
      resolveAuth: async () => ({ headers: { 'x-api-key': 'k' } }),
      resolveUserId: () => brandString<AnonymousUserId>('user-1'),
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      onDiagnostic: event => events.push(event),
    })

    // Non-2xx with > 1024 char error body + x-request-id header.
    vi.stubGlobal('fetch', async () => new Response('E'.repeat(1200), {
      status: 502,
      headers: { 'x-request-id': 'ds-req-502' },
    }))
    await expect(async () => {
      for await (const _chunk of adapter.stream({
        provider: 'deepseek-official',
        model: baseOptions.models[0]!.id,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        sessionId,
      })) { /* drain */ }
    }).rejects.toThrow()

    expect(events.some(ev => ev.event === 'llm.request.start' && ev.data?.baseURL === 'https://api.deepseek.example/anthropic')).toBe(true)
    const failed = events.find(ev => ev.event === 'llm.request.failed')
    expect(failed).toMatchObject({
      level: 'error',
      sessionId: 'sess-ds-1',
      requestId: 'ds-req-502',
    })
    expect(String(failed?.data?.errorBodySnippet)).toContain('...[truncated]')

    // Completed SSE stream with sessionId and correlation header.
    events.length = 0
    const sseBody = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"deepseek-chat","content":[],"stop_reason":null,"usage":{"input_tokens":5,"output_tokens":0}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join('\n')
    vi.stubGlobal('fetch', async () => new Response(sseBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'x-deepseek-request-id': 'ds-req-ok' },
    }))
    for await (const _chunk of adapter.stream({
      provider: 'deepseek-official',
      model: baseOptions.models[0]!.id,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      sessionId,
    })) { /* drain */ }
    expect(events.some(ev => ev.event === 'llm.request.completed' && ev.requestId === 'ds-req-ok' && ev.sessionId === 'sess-ds-1')).toBe(true)

    // Malformed baseURL fallback in redactEndpointUrl (before fetch throws).
    events.length = 0
    const malformedAdapter = new DeepSeekAdapter({
      options: () => ({ ...baseOptions, baseURL: 'not a valid url' }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'k' } }),
      resolveUserId: () => brandString<AnonymousUserId>('user-1'),
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      onDiagnostic: event => events.push(event),
    })
    vi.stubGlobal('fetch', async () => { throw new Error('invalid url') })
    await expect(async () => {
      for await (const _chunk of malformedAdapter.stream({
        provider: 'deepseek-official',
        model: baseOptions.models[0]!.id,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* drain */ }
    }).rejects.toThrow()
    expect(events.some(ev => ev.event === 'llm.request.failed' && ev.data?.baseURL === 'not a valid url')).toBe(true)
  })
})
