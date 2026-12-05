import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmDiagnosticEvent } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai'
import { createDiagnosticFetch, supportsDiagnosticFetch, type PiAiWireObservation } from '../src/diagnostics.ts'
import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'

const streamSimple = vi.hoisted(() => vi.fn())
vi.mock('@earendil-works/pi-ai/api/openai-completions.lazy', () => ({ openAICompletionsApi: () => ({ stream: streamSimple, streamSimple }) }))
afterEach(() => { streamSimple.mockReset(); vi.restoreAllMocks() })

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
const sampleMsg = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: 'assistant', content: [{ type: 'text', text: 'ok' }], api: 'openai-completions', provider: 'local-gateway', model: 'local-model',
  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: ZERO_COST },
  stopReason: 'stop', timestamp: Date.now(), ...overrides,
})
async function* yieldEvents(events: readonly AssistantMessageEvent[]): AsyncGenerator<AssistantMessageEvent> {
  for (const e of events) yield e
}

describe('llm-pi-ai diagnostics', () => {
  it('wraps fetch streams, redacts error bodies, resets on retries, and emits failure/abort diagnostics', async () => {
    expect([supportsDiagnosticFetch('openai-completions'), supportsDiagnosticFetch('google-generative-ai')]).toEqual([true, false])
    const obsOk: PiAiWireObservation = {}
    const okRes = await createDiagnosticFetch(obsOk, Date.now(), async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('hi')); c.close() } }), { status: 200, headers: { 'x-request-id': 'req-ok' } }))('https://x/v1')
    expect([await okRes.text(), obsOk.httpStatus, obsOk.requestId]).toEqual(['hi', 200, 'req-ok'])
    expect((await createDiagnosticFetch({}, Date.now(), async () => new Response(null, { status: 204 }))('https://x/v1')).body).toBeNull()
    const [obsStream, sockErr]: [PiAiWireObservation, Error] = [{}, new Error('closed')]
    await expect((await createDiagnosticFetch(obsStream, Date.now(), async () => new Response(new ReadableStream({ pull() { throw sockErr } }), { status: 200 }))('https://x/v1')).text()).rejects.toThrow('closed')
    expect(obsStream.transportError).toBe(sockErr)
    let cancelled = false
    const cRes = await createDiagnosticFetch({}, Date.now(), async () => new Response(new ReadableStream({ pull() {}, cancel() { cancelled = true } }), { status: 200 }))('https://x/v1')
    await cRes.body!.cancel('done'); expect(cancelled).toBe(true)
    const obsLong: PiAiWireObservation = {}; const obsEmpty: PiAiWireObservation = {}
    const obsClone: PiAiWireObservation = {}; const obsThrow: PiAiWireObservation = {}
    await createDiagnosticFetch(obsLong, Date.now(), async () => new Response(`<html>Bearer secretToken12345 ${'e'.repeat(600)}</html>`, { status: 502 }))('https://x/v1')
    await createDiagnosticFetch(obsEmpty, Date.now(), async () => new Response('', { status: 500 }))('https://x/v1')
    await createDiagnosticFetch(obsClone, Date.now(), async () => { const r = new Response('b', { status: 503 }); r.clone = () => { throw new Error('clone') }; return r })('https://x/v1')
    await expect(createDiagnosticFetch(obsThrow, Date.now(), async () => { throw new Error('ECONNREFUSED') })('https://x/v1')).rejects.toThrow('ECONNREFUSED')
    expect(obsLong.errorBodySnippet).toContain('[REDACTED]')
    expect([obsLong.errorBodySnippet?.endsWith('...[truncated]'), obsEmpty.errorBodySnippet, obsClone.httpStatus, obsThrow.transportError instanceof Error]).toEqual([true, undefined, 503, true])

    const retryObs: PiAiWireObservation = {}
    let attempts = 0
    const retryFetch = createDiagnosticFetch(retryObs, Date.now(), async () => (++attempts === 1 ? new Response('transient 500', { status: 500, headers: { 'x-request-id': 'r1' } }) : new Response('ok', { status: 200, headers: { 'x-request-id': 'r2' } })))
    await retryFetch('https://x/v1'); expect(retryObs).toMatchObject({ httpStatus: 500, errorBodySnippet: 'transient 500' })
    await retryFetch('https://x/v1'); expect(retryObs).toMatchObject({ httpStatus: 200, requestId: 'r2', errorBodySnippet: undefined, transportError: undefined })

    const rec: LlmDiagnosticEvent[] = []
    const profiles = () => resolveProfiles({ 'local-gateway': { api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', models: [{ id: 'local-model', input: ['text', 'image'], contextWindow: 8192, maxTokens: 1024 }] } })
    const adapter = new PiAiAdapter({ profiles, resolveApiKey: () => Promise.resolve('k'), auth: memoryAuth(), onDiagnostic: (e) => { rec.push(e) } })
    const sessionId = brandString<SessionId>('sess-pi-1')
    const runCase = async (res: () => Response, events: AssistantMessageEvent[]): Promise<void> => {
      rec.length = 0
      streamSimple.mockImplementationOnce((_m: unknown, _c: unknown, opts: { fetch?: typeof fetch }) => (async function* () { vi.stubGlobal('fetch', async () => res()); await opts.fetch?.('http://127.0.0.1:9/v1'); yield* yieldEvents(events) })())
      for await (const _c of adapter.stream({ provider: 'local-gateway', model: 'local-model', messages: [], sessionId })) { /* drain */ }
    }

    await runCase(() => new Response(null, { status: 204, headers: { 'x-request-id': 'req-done' } }), [{ type: 'done', reason: 'stop', message: sampleMsg() }])
    expect(rec).toHaveLength(0)
    await runCase(() => new Response('bad gw', { status: 502, headers: { 'x-request-id': 'req-err' } }), [{ type: 'error', reason: 'error', error: sampleMsg({ stopReason: 'error', errorMessage: 'HTTP 502' }) }])
    expect(rec.some(ev => ev.event === 'llm.request.failed' && ev.requestId === 'req-err' && ev.sessionId === 'sess-pi-1' && ev.data?.httpStatus === 502)).toBe(true)
    await runCase(() => new Response(null, { status: 204, headers: { 'x-request-id': 'req-ab' } }), [{ type: 'error', reason: 'aborted', error: sampleMsg({ stopReason: 'aborted', errorMessage: 'cancelled' }) }])
    expect(rec.some(ev => ev.event === 'llm.request.aborted' && ev.requestId === 'req-ab')).toBe(true)
    await expect(runCase(() => new Response(null, { status: 204, headers: { 'x-request-id': 'req-th' } }), [])).rejects.toThrow('ended without done/error')
    expect(rec.some(ev => ev.event === 'llm.request.failed' && ev.requestId === 'req-th')).toBe(true)

    const throwing = new PiAiAdapter({ profiles, resolveApiKey: () => Promise.resolve('k'), auth: memoryAuth(), resolveAttachments: () => { throw 'str-fail' }, onDiagnostic: (e) => { rec.push(e) } })
    const imgMsg = [{ role: 'user' as const, content: [{ type: 'image' as const, attachment: { id: brandString('a1'), mediaType: 'image/png', bytes: 1, width: 1, height: 1 } as never }] }]
    rec.length = 0; await expect(async () => { for await (const _c of throwing.stream({ provider: 'local-gateway', model: 'local-model', messages: imgMsg })) { /* drain */ } }).rejects.toBe('str-fail')
    expect(rec.some(ev => ev.event === 'llm.request.failed' && ev.msg.includes('str-fail'))).toBe(true)
    const ac = new AbortController(); ac.abort(); rec.length = 0
    await expect(async () => { for await (const _c of throwing.stream({ provider: 'local-gateway', model: 'local-model', messages: imgMsg, signal: ac.signal })) { /* drain */ } }).rejects.toThrow('aborted by caller')
    expect(rec.some(ev => ev.event === 'llm.request.aborted' && ev.level === 'warn')).toBe(true)
  })
})
