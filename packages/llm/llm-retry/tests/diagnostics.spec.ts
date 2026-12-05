import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ProviderRequestId, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as llmRetry from '../src/index.ts'

describe('llm-retry diagnostics logging', () => {
  it('logs llm.retry.scheduled warnings via ctx.logger for normal and always policies', async () => {
    const ctx = new Context()
    const entries: Array<{ type: string; msg: string; detail: Record<string, unknown> }> = []
    ctx.logger.exporter({
      levels: { default: LoggerLevel.WARN },
      export: (message) => {
        entries.push({ type: message.type, msg: String(message.args[0]), detail: message.args[1] as Record<string, unknown> })
      },
    })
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
    expect(entries[0]).toMatchObject({
      type: 'warn',
      detail: { requestId: 'req-429', mode: 'normal', maxRetries: 2, httpStatus: 429 },
    })
    expect(entries[0]?.msg).toContain('llm.retry.scheduled:')
    expect(entries[1]).toMatchObject({
      type: 'warn',
      detail: { mode: 'always', failureCode: 'TRANSPORT' },
    })
    expect(entries[1]?.msg).toContain('llm.retry.scheduled:')
    await ctx.fiber.dispose()
  })
})
