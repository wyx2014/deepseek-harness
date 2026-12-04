import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai'
import {
  createDiagnosticFetch,
  extractRequestId,
  sanitizeUrlForDiagnostic,
  supportsDiagnosticFetch,
  type PiAiDiagnosticEvent,
  type PiAiWireObservation,
} from '../src/diagnostics.ts'
import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'

const streamSimple = vi.hoisted(() => vi.fn())

vi.mock('@earendil-works/pi-ai/api/openai-completions.lazy', () => ({
  openAICompletionsApi: () => ({ stream: streamSimple, streamSimple }),
}))

afterEach(() => {
  streamSimple.mockReset()
  vi.restoreAllMocks()
})

function sampleMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    api: 'openai-completions',
    provider: 'local-gateway',
    model: 'local-model',
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
    ...overrides,
  }
}

async function* yieldEvents(events: readonly AssistantMessageEvent[]): AsyncGenerator<AssistantMessageEvent> {
  for (const event of events) yield event
}

describe('llm-pi-ai diagnostics helpers', () => {
  it('identifies fetch-capable protocols and sanitizes URLs and request ids', () => {
    expect(supportsDiagnosticFetch('openai-completions')).toBe(true)
    expect(supportsDiagnosticFetch('google-generative-ai')).toBe(false)
    expect(sanitizeUrlForDiagnostic(undefined)).toBeUndefined()
    expect(sanitizeUrlForDiagnostic('')).toBeUndefined()
    expect(sanitizeUrlForDiagnostic('https://user:pass@api.example.com/v1?api_key=sec&model=chat')).toBe(
      'https://***@api.example.com/v1?api_key=%5BREDACTED%5D&model=chat',
    )
    expect(sanitizeUrlForDiagnostic('not-a-valid-url')).toBe('not-a-valid-url')

    expect(extractRequestId(new Headers({ 'x-request-id': 'req-1' }))).toBe('req-1')
    expect(extractRequestId(new Headers({ 'cf-ray': 'ray-9' }))).toBe('ray-9')
    expect(extractRequestId(new Headers())).toBeUndefined()
  })

  it('captures wire status, request id, error body snippets, null bodies, stream errors, and fetch throws', async () => {
    // 200 with streaming chunks and clean EOF.
    const obsOk: PiAiWireObservation = {}
    const okFetch = createDiagnosticFetch(obsOk, Date.now(), async () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('hello'))
          controller.close()
        },
      }),
      { status: 200, headers: { 'x-request-id': 'req-ok' } },
    ))
    const okRes = await okFetch('https://api.example.com/v1')
    expect(await okRes.text()).toBe('hello')
    expect(obsOk.httpStatus).toBe(200)
    expect(obsOk.requestId).toBe('req-ok')
    expect(obsOk.ttfbMs).toBeGreaterThanOrEqual(0)

    // 204 null body passes straight through.
    const obsNull: PiAiWireObservation = {}
    const nullFetch = createDiagnosticFetch(obsNull, Date.now(), async () => new Response(null, { status: 204 }))
    const nullRes = await nullFetch('https://api.example.com/v1')
    expect(nullRes.body).toBeNull()

    // Mid-stream reader failure captures transportError before pi-ai flattens it, and cancel forwards cleanly.
    const obsStreamErr: PiAiWireObservation = {}
    const socketErr = new Error('other side closed')
    const streamErrFetch = createDiagnosticFetch(obsStreamErr, Date.now(), async () => new Response(
      new ReadableStream({
        pull() { throw socketErr },
      }),
      { status: 200 },
    ))
    const errStreamRes = await streamErrFetch('https://api.example.com/v1')
    await expect(errStreamRes.text()).rejects.toThrow('other side closed')
    expect(obsStreamErr.transportError).toBe(socketErr)

    let cancelled = false
    const obsCancel: PiAiWireObservation = {}
    const cancelFetch = createDiagnosticFetch(obsCancel, Date.now(), async () => new Response(
      new ReadableStream({
        pull() {},
        cancel() { cancelled = true },
      }),
      { status: 200 },
    ))
    const cancelRes = await cancelFetch('https://api.example.com/v1')
    await cancelRes.body!.cancel('done')
    expect(cancelled).toBe(true)

    // Non-2xx with long error body, empty error body, and failing clone().text().
    const obsLongErr: PiAiWireObservation = {}
    const longErrFetch = createDiagnosticFetch(obsLongErr, Date.now(), async () => new Response('e'.repeat(1200), { status: 502 }))
    await longErrFetch('https://api.example.com/v1')
    expect(obsLongErr.errorBodySnippet?.endsWith('...[truncated]')).toBe(true)

    const obsEmptyErr: PiAiWireObservation = {}
    const emptyErrFetch = createDiagnosticFetch(obsEmptyErr, Date.now(), async () => new Response('', { status: 500 }))
    await emptyErrFetch('https://api.example.com/v1')
    expect(obsEmptyErr.errorBodySnippet).toBeUndefined()

    const obsCloneErr: PiAiWireObservation = {}
    const cloneErrFetch = createDiagnosticFetch(obsCloneErr, Date.now(), async () => {
      const res = new Response('body', { status: 503 })
      res.clone = () => { throw new Error('clone failed') }
      return res
    })
    await cloneErrFetch('https://api.example.com/v1')
    expect(obsCloneErr.httpStatus).toBe(503)

    // Raw fetch rejection captures transportError.
    const obsThrow: PiAiWireObservation = {}
    const netErr = new Error('ECONNREFUSED')
    const throwFetch = createDiagnosticFetch(obsThrow, Date.now(), async () => { throw netErr })
    await expect(throwFetch('https://api.example.com/v1')).rejects.toThrow('ECONNREFUSED')
    expect(obsThrow.transportError).toBe(netErr)
  })
})

describe('PiAiAdapter diagnostic events', () => {
  function createAdapter(events: PiAiDiagnosticEvent[]): PiAiAdapter {
    return new PiAiAdapter({
      profiles: () => resolveProfiles({
        'local-gateway': {
          api: 'openai-completions',
          baseURL: 'http://127.0.0.1:9/v1',
          models: [{ id: 'local-model', contextWindow: 8192, maxTokens: 1024 }],
        },
      }),
      resolveApiKey: () => Promise.resolve('test-key'),
      auth: memoryAuth(),
      onDiagnostic: event => events.push(event),
    })
  }

  it('emits start, completed, error, aborted, and thrown-error diagnostics with sessionId and wire observations', async () => {
    const recorded: PiAiDiagnosticEvent[] = []
    const adapter = createAdapter(recorded)
    const sessionId = brandString<SessionId>('sess-pi-1')

    // Completed finish with wrapped fetch capturing x-request-id.
    streamSimple.mockImplementationOnce((_m: unknown, _c: unknown, opts: { fetch?: typeof fetch }) => {
      return (async function* () {
        vi.stubGlobal('fetch', async () => new Response(null, { status: 204, headers: { 'x-request-id': 'req-done' } }))
        await opts.fetch?.('http://127.0.0.1:9/v1')
        yield* yieldEvents([{ type: 'done', reason: 'stop', message: sampleMessage() }])
      })()
    })
    for await (const _chunk of adapter.stream({ provider: 'local-gateway', model: 'local-model', messages: [], sessionId })) { /* drain */ }
    expect(recorded.some(ev => ev.event === 'llm.request.completed' && ev.requestId === 'req-done' && ev.sessionId === 'sess-pi-1')).toBe(true)

    // In-stream error finish with wrapped fetch error observation.
    recorded.length = 0
    streamSimple.mockImplementationOnce((_m: unknown, _c: unknown, opts: { fetch?: typeof fetch }) => {
      return (async function* () {
        vi.stubGlobal('fetch', async () => new Response('bad gateway', { status: 502, headers: { 'x-request-id': 'req-err' } }))
        await opts.fetch?.('http://127.0.0.1:9/v1')
        yield* yieldEvents([{ type: 'error', reason: 'error', error: sampleMessage({ stopReason: 'error', errorMessage: 'HTTP 502' }) }])
      })()
    })
    for await (const _chunk of adapter.stream({ provider: 'local-gateway', model: 'local-model', messages: [], sessionId })) { /* drain */ }
    expect(recorded.some(ev => ev.event === 'llm.request.failed' && ev.requestId === 'req-err' && ev.data?.httpStatus === 502)).toBe(true)

    // In-stream aborted finish.
    recorded.length = 0
    streamSimple.mockImplementationOnce((_m: unknown, _c: unknown, opts: { fetch?: typeof fetch }) => {
      return (async function* () {
        vi.stubGlobal('fetch', async () => new Response(null, { status: 204, headers: { 'x-request-id': 'req-abort' } }))
        await opts.fetch?.('http://127.0.0.1:9/v1')
        yield* yieldEvents([{ type: 'error', reason: 'aborted', error: sampleMessage({ stopReason: 'aborted', errorMessage: 'cancelled' }) }])
      })()
    })
    for await (const _chunk of adapter.stream({ provider: 'local-gateway', model: 'local-model', messages: [], sessionId })) { /* drain */ }
    expect(recorded.some(ev => ev.event === 'llm.request.aborted' && ev.requestId === 'req-abort')).toBe(true)

    // Empty stream ends without done/error -> toStreamChunks throws LlmError(STREAM_CLOSED).
    recorded.length = 0
    streamSimple.mockImplementationOnce((_m: unknown, _c: unknown, opts: { fetch?: typeof fetch }) => {
      return (async function* () {
        vi.stubGlobal('fetch', async () => new Response(null, { status: 204, headers: { 'x-request-id': 'req-throw' } }))
        await opts.fetch?.('http://127.0.0.1:9/v1')
      })()
    })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'local-gateway', model: 'local-model', messages: [], sessionId })) { /* drain */ }
    }).rejects.toThrow('ended without done/error')
    expect(recorded.some(ev => ev.event === 'llm.request.failed' && ev.requestId === 'req-throw')).toBe(true)

    // Non-Error throw before streamSimple (e.g. from resolveAttachments) exercises non-Error message stringification.
    recorded.length = 0
    const throwingAdapter = new PiAiAdapter({
      profiles: () => resolveProfiles({
        'local-gateway': {
          api: 'openai-completions',
          baseURL: 'http://127.0.0.1:9/v1',
          models: [{ id: 'local-model', input: ['text', 'image'], contextWindow: 8192, maxTokens: 1024 }],
        },
      }),
      resolveApiKey: () => Promise.resolve('test-key'),
      auth: memoryAuth(),
      resolveAttachments: () => { throw 'string-failure' },
      onDiagnostic: event => recorded.push(event),
    })
    await expect(async () => {
      for await (const _chunk of throwingAdapter.stream({
        provider: 'local-gateway',
        model: 'local-model',
        messages: [{ role: 'user', content: [{ type: 'image', attachment: { id: brandString('att-1'), mediaType: 'image/png', bytes: 1, width: 1, height: 1 } as never }] }],
      })) { /* drain */ }
    }).rejects.toBe('string-failure')
    expect(recorded.some(ev => ev.event === 'llm.request.failed' && ev.msg.includes('string-failure'))).toBe(true)

    recorded.length = 0
    const controller = new AbortController()
    controller.abort()
    await expect(async () => {
      for await (const _chunk of throwingAdapter.stream({
        provider: 'local-gateway',
        model: 'local-model',
        messages: [{ role: 'user', content: [{ type: 'image', attachment: { id: brandString('att-1'), mediaType: 'image/png', bytes: 1, width: 1, height: 1 } as never }] }],
        signal: controller.signal,
      })) { /* drain */ }
    }).rejects.toThrow('aborted by caller')
    expect(recorded.some(ev => ev.event === 'llm.request.aborted' && ev.level === 'warn')).toBe(true)
  })
})
