import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmDiagnosticEvent } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import { DeepSeekAdapter } from '../src/adapter.ts'
import { resolveAdapterOptions } from '../src/config.ts'

afterEach(() => { vi.restoreAllMocks() })

describe('DeepSeekAdapter diagnostic logging', () => {
  it('emits failure and abort diagnostics with requestId, redacted baseURL, and bounded non-JSON snippets', async () => {
    const [events, sessionId]: [LlmDiagnosticEvent[], SessionId] = [[], brandString<SessionId>('sess-ds-1')]
    const base = { ...resolveAdapterOptions({ baseURL: 'https://api.deepseek.example/anthropic' }), baseURL: 'https://user:pass@api.deepseek.example/anthropic?api_key=secret' }
    const mk = (opts = base) => new DeepSeekAdapter({ options: () => opts, resolveAuth: async () => ({ headers: { 'x-api-key': 'k' } }), resolveUserId: () => brandString<AnonymousUserId>('u1'), prepareExtensions: async () => ({ fields: {}, accept: async () => {} }), onDiagnostic: (e) => { events.push(e) } })
    const req = { provider: 'deepseek-official', model: base.models[0]!.id, sessionId, messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }] }

    vi.stubGlobal('fetch', async () => new Response(`<html>Bearer secretToken12345 ${'E'.repeat(600)}</html>`, { status: 502, headers: { 'x-request-id': 'ds-502' } }))
    await expect(async () => { for await (const _c of mk().stream(req)) { /* drain */ } }).rejects.toThrow()
    expect(events).toHaveLength(1)
    const failed = events[0]
    expect(failed).toMatchObject({ level: 'error', event: 'llm.request.failed', sessionId: 'sess-ds-1', requestId: 'ds-502', data: { httpStatus: 502 } })
    expect(String(failed?.data?.baseURL)).toContain('%5BREDACTED%5D')
    expect(String(failed?.data?.errorBodySnippet)).toContain('[REDACTED]')
    expect(String(failed?.data?.errorBodySnippet)).toContain('...[truncated]')

    events.length = 0
    const sse = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"deepseek-chat","content":[],"stop_reason":null,"usage":{"input_tokens":5,"output_tokens":0}}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
    vi.stubGlobal('fetch', async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream', 'x-deepseek-request-id': 'ds-ok' } }))
    for await (const _c of mk().stream(req)) { /* drain */ }
    expect(events).toHaveLength(0)

    events.length = 0
    vi.stubGlobal('fetch', async () => { throw new Error('network reset') })
    const { sessionId: _omit, ...reqNoSession } = req
    await expect(async () => { for await (const _c of mk({ ...base, baseURL: 'not a url' }).stream({ ...reqNoSession, purpose: 'compaction' })) { /* drain */ } }).rejects.toThrow()
    expect(events[0]).toMatchObject({ event: 'llm.request.failed', data: { baseURL: 'not a url', purpose: 'compaction' } })

    events.length = 0
    const ac = new AbortController()
    ac.abort()
    await expect(async () => { for await (const _c of mk().stream({ ...req, signal: ac.signal })) { /* drain */ } }).rejects.toThrow()
    expect(events[0]).toMatchObject({ level: 'warn', event: 'llm.request.aborted' })
  })
})
