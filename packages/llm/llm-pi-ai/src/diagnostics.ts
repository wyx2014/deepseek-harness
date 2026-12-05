/** Diagnostic fetch wrapper and wire metadata capture for pi-ai requests. @module dsh-llm-pi-ai/diagnostics */

import type { FetchFunction } from '@earendil-works/pi-ai'
import { extractLlmRequestId } from '@deepseek-ai/dsh-llm'

/** Per-request wire facts observed while wrapping one pi-ai fetch call. */
export interface PiAiWireObservation {
  httpStatus?: number | undefined
  requestId?: string | undefined
  ttfbMs?: number | undefined
  errorBodySnippet?: string | undefined
  transportError?: unknown
}

const FETCH_APIS = new Set([
  'openai-completions', 'openai-responses', 'azure-openai-responses',
  'openai-codex-responses', 'anthropic-messages', 'mistral-conversations', 'pi-messages',
])

/**
 * Report whether pi-ai's adapter for `api` accepts a custom `options.fetch` function.
 * @param api - pi-ai wire protocol identifier.
 * @returns true when passing `options.fetch` is supported without throwing.
 */
export const supportsDiagnosticFetch = (api: string): boolean => FETCH_APIS.has(api)

/**
 * Wrap `fetch` to record wire status, request id, TTFB, truncated error body snippets,
 * and raw transport or mid-stream read errors without altering response bytes or headers.
 * @param obs - mutable per-request record reset at the start of each fetch attempt.
 * @param startedAt - epoch milliseconds when the request started.
 * @param baseFetch - optional fetch implementation; defaults to `globalThis.fetch`.
 * @returns fetch wrapper suitable for pi-ai's `SimpleStreamOptions.fetch`.
 */
export function createDiagnosticFetch(obs: PiAiWireObservation, startedAt: number, baseFetch?: FetchFunction): FetchFunction {
  return async (input, init) => {
    Object.assign(obs, { httpStatus: undefined, requestId: undefined, errorBodySnippet: undefined, transportError: undefined })
    let response: Response
    try { response = await (baseFetch ?? globalThis.fetch)(input, init) } catch (error: unknown) { obs.transportError = error; throw error }
    obs.httpStatus = response.status
    obs.requestId = extractLlmRequestId(response.headers)
    obs.ttfbMs = Math.max(0, Date.now() - startedAt)
    if (!response.ok) {
      try {
        const text = await response.clone().text()
        if (text.length > 0) obs.errorBodySnippet = text.length > 1024 ? `${text.slice(0, 1024)}...[truncated]` : text
      } catch (_bodyReadFailed) { /* best-effort error body capture */ }
      return response
    }
    if (response.body === null) return response
    const reader = response.body.getReader()
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        try { const ch = await reader.read(); if (ch.done) c.close(); else c.enqueue(ch.value) }
        catch (error: unknown) { obs.transportError = error; c.error(error) }
      },
      async cancel(reason) { await reader.cancel(reason) },
    })
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
}
