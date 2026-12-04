import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ProviderRequestId, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as llmRetry from '../src/index.ts'

describe('llm-retry diagnostics logging', () => {
  it('logs structured llm.retry.scheduled events for normal and always policies with and without provider metadata', async () => {
    const ctx = new Context()
    const logs: Array<Record<string, unknown>> = []
    ctx.provide('diagnostics')
    ctx.set('diagnostics', { log: (entry: Record<string, unknown>) => logs.push(entry) })
    ctx.provide('agents')
    ctx.set('agents', {})
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(llmRetry, {})

    const session = ctx.sessions.create()
    const agent = { id: session.id, session } as never
    const controller = new AbortController()

    const normalPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 2, backoff: { initialDelayMs: 1, maxDelayMs: 5 } }, 'test')
    const decision1 = await ctx.waterfall('agent/request-error', {
      agent,
      turn: 1,
      step: 1,
      provider: 'p1',
      failure: { code: 'RATE_LIMIT', message: '429', status: 429, requestId: ProviderRequestId('req-429') },
      retryPolicy: normalPolicy,
      signal: controller.signal,
    }, async () => undefined)
    expect(decision1).toEqual({ kind: 'retry' })

    const alwaysPolicy = resolveRetryPolicy({ mode: 'always', backoff: { initialDelayMs: 1, maxDelayMs: 5 } }, 'test')
    const decision2 = await ctx.waterfall('agent/request-error', {
      agent,
      turn: 1,
      step: 2,
      provider: 'p2',
      failure: { code: 'TRANSPORT', message: 'reset' },
      retryPolicy: alwaysPolicy,
      signal: controller.signal,
    }, async () => undefined)
    expect(decision2).toEqual({ kind: 'retry' })

    expect(logs).toHaveLength(2)
    expect(logs[0]).toMatchObject({
      level: 'warn',
      module: 'llm',
      event: 'llm.retry.scheduled',
      requestId: 'req-429',
      data: { provider: 'p1', mode: 'normal', maxRetries: 2, httpStatus: 429 },
    })
    expect(logs[1]).toMatchObject({
      level: 'warn',
      module: 'llm',
      event: 'llm.retry.scheduled',
      data: { provider: 'p2', mode: 'always' },
    })
    await ctx.fiber.dispose()
  })
})
