/**
 * Diagnostic fetch wrapper and wire metadata capture for pi-ai requests.
 *
 * Captures HTTP status, provider request ids, time-to-first-byte, truncated
 * non-2xx error body snippets, and raw transport or stream-read errors before
 * pi-ai flattens thrown objects to plain strings.
 *
 * @module dsh-llm-pi-ai/diagnostics
 */

import type { FetchFunction } from '@earendil-works/pi-ai'

/** Structured diagnostic record emitted at pi-ai request and stream boundaries. */
export interface PiAiDiagnosticEvent {
  readonly level: 'info' | 'warn' | 'error'
  readonly event: string
  readonly msg: string
  readonly sessionId?: string
  readonly requestId?: string
  readonly durationMs?: number
  readonly data?: Record<string, unknown>
  readonly error?: unknown
}

/** Per-request wire facts observed while wrapping one pi-ai fetch call. */
export interface PiAiWireObservation {
  httpStatus?: number | undefined
  requestId?: string | undefined
  ttfbMs?: number | undefined
  errorBodySnippet?: string | undefined
  transportError?: unknown
}

const FETCH_CAPABLE_APIS: ReadonlySet<string> = new Set([
  'openai-completions',
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'anthropic-messages',
  'mistral-conversations',
  'pi-messages',
])

const REQUEST_ID_HEADERS = [
  'x-request-id',
  'request-id',
  'x-deepseek-request-id',
  'anthropic-request-id',
  'x-amzn-requestid',
  'cf-ray',
] as const

const SENSITIVE_QUERY_PARAM = /(?:key|token|secret|auth|sig|signature|password|passwd|pwd|credential)/iu
const MAX_ERROR_BODY_SNIPPET = 1024

/**
 * Report whether pi-ai's adapter for `api` accepts a custom `options.fetch` function.
 * @param api - pi-ai wire protocol identifier.
 * @returns true when passing `options.fetch` is supported without throwing.
 */
export function supportsDiagnosticFetch(api: string): boolean {
  return FETCH_CAPABLE_APIS.has(api)
}

/**
 * Sanitize a provider URL for diagnostic logging by stripping userinfo and redacting sensitive query values.
 * @param raw - raw URL string from model configuration.
 * @returns sanitized URL string, or `undefined` when empty.
 */
export function sanitizeUrlForDiagnostic(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.length === 0) return undefined
  try {
    const parsed = new URL(raw)
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      parsed.username = '***'
      parsed.password = ''
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]')
      }
    }
    return parsed.toString()
  } catch (_invalidUrl) {
    return raw
  }
}

/**
 * Extract the first provider correlation header from an HTTP response.
 * @param headers - response headers returned by `fetch`.
 * @returns correlation id when present and non-empty.
 */
export function extractRequestId(headers: Headers): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers.get(name)
    if (value !== null && value.length > 0) return value
  }
  return undefined
}

/**
 * Wrap `fetch` to record wire status, request id, TTFB, truncated error body snippets,
 * and raw transport or mid-stream read errors without altering response bytes or headers.
 * @param observation - mutable per-request record populated as the call progresses.
 * @param startedAt - epoch milliseconds when the request started.
 * @param baseFetch - optional fetch implementation; defaults to `globalThis.fetch` at call time.
 * @returns fetch wrapper suitable for pi-ai's `SimpleStreamOptions.fetch`.
 */
export function createDiagnosticFetch(
  observation: PiAiWireObservation,
  startedAt: number,
  baseFetch?: FetchFunction,
): FetchFunction {
  return async (input, init) => {
    const activeFetch = baseFetch ?? globalThis.fetch
    let response: Response
    try {
      response = await activeFetch(input, init)
    } catch (error: unknown) {
      observation.transportError = error
      throw error
    }
    observation.httpStatus = response.status
    observation.requestId = extractRequestId(response.headers)
    observation.ttfbMs = Math.max(0, Date.now() - startedAt)
    if (!response.ok) {
      try {
        const text = await response.clone().text()
        if (text.length > 0) {
          observation.errorBodySnippet = text.length > MAX_ERROR_BODY_SNIPPET
            ? `${text.slice(0, MAX_ERROR_BODY_SNIPPET)}...[truncated]`
            : text
        }
      } catch (_bodyReadFailed) {
        // Error body snippet capture is best-effort and must not mask the HTTP response.
      }
      return response
    }
    if (response.body === null) return response
    const reader = response.body.getReader()
    const observedBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read()
          if (chunk.done) {
            controller.close()
            return
          }
          controller.enqueue(chunk.value)
        } catch (error: unknown) {
          observation.transportError = error
          controller.error(error)
        }
      },
      async cancel(reason) {
        await reader.cancel(reason)
      },
    })
    return new Response(observedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
}
