import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ProviderRequestId, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as llmRetry from '../src/index.ts'

describe('llm-retry diagnostics logging', () => {
  it('logs structured llm.retry.scheduled events for normal and always policies', async () => {
    const [ctx, logs]: [Context, Array<Record<string, unknown>>] = [new Context(), []]
    ctx.provide('diagnostics'); ctx.set('diagnostics', { log: (e: Record<string, unknown>) => { logs.push(e) } })
    ctx.provide('agents'); ctx.set('agents', {})
    await ctx.plugin(SessionStore); await ctx.plugin(SessionProjectionRegistry); await ctx.plugin(llmRetry, {})
    const session = ctx.sessions.create()
    const [agent, signal] = [{ id: session.id, session } as never, new AbortController().signal]
    expect(await ctx.waterfall('agent/request-error', {
      agent, turn: 1, step: 1, provider: 'p1', signal,
      failure: { code: 'RATE_LIMIT', message: '429', status: 429, requestId: ProviderRequestId('req-429') },
      retryPolicy: resolveRetryPolicy({ mode: 'normal', maxRetries: 2, backoff: { initialDelayMs: 1, maxDelayMs: 5 } }, 't'),
    }, async () => undefined)).toEqual({ kind: 'retry' })
    expect(await ctx.waterfall('agent/request-error', {
      agent, turn: 1, step: 2, provider: 'p2', signal, failure: { code: 'TRANSPORT', message: 'reset' },
      retryPolicy: resolveRetryPolicy({ mode: 'always', backoff: { initialDelayMs: 1, maxDelayMs: 5 } }, 't'),
    }, async () => undefined)).toEqual({ kind: 'retry' })
    expect(logs[0]).toMatchObject({ level: 'warn', module: 'llm', event: 'llm.retry.scheduled', requestId: 'req-429', data: { mode: 'normal', maxRetries: 2, httpStatus: 429 } })
    expect(logs[1]).toMatchObject({ level: 'warn', module: 'llm', event: 'llm.retry.scheduled', data: { mode: 'always' } })
    await ctx.fiber.dispose()
  })
})
