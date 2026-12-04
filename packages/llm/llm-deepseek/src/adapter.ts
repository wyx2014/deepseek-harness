/** Direct Messages transport with one cancellable lifecycle per model request. */

import { attributionHeaders, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ImageAttachmentAccessResolver, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { DeepSeekLlmApiJson } from '@deepseek-ai/dsh-deepseek-llm-api-extensions'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { modelInfo } from './model-info.ts'
import type { DeepSeekAdapterOptions, DeepSeekConnectionOptions as Connection } from './types.ts'
import { DeepSeekFileStore } from './file-store.ts'
import { MESSAGES_FILES_BETA, MESSAGES_TOOL_CHANGES_BETA, messagesApiRoot } from './messages-api.ts'
import { FileResolutionFailure, RequestFiles } from './request-files.ts'
import { prepareRequestExtensions } from './request-extensions.ts'
import { imagePricing, inlineImages, prepareFileIds, prepareImages } from './images.ts'
import { serialize } from './serialize.ts'
import { parseSse } from './sse.ts'
import { translate } from './translate.ts'
import { providerError, providerErrorDetail } from './transport.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { resolveRequestImageTarget } from './request-pricing.ts'

interface DeepSeekWireObservation {
  httpStatus?: number | undefined
  requestId?: string | undefined
  ttfbMs?: number | undefined
  errorBodySnippet?: string | undefined
}

function redactEndpointUrl(raw: string): string {
  try {
    const u = new URL(raw)
    u.username = ''
    u.password = ''
    u.search = ''
    return u.toString()
  } catch (_malformedUrl) {
    return raw
  }
}

function responseCorrelationId(headers: Headers): string | undefined {
  for (const header of ['x-request-id', 'request-id', 'x-deepseek-request-id', 'anthropic-request-id']) {
    const val = headers.get(header)
    if (val !== null && val.length > 0) return val
  }
  return undefined
}

/** DeepSeek provider using Messages content and native thinking replay. */
export class DeepSeekAdapter<C extends Connection = Connection> extends LlmAdapter {
  private readonly files: DeepSeekFileStore
  private readonly imageAccess: ImageAttachmentAccessResolver = (ref) => {
    const attachments = this.dependencies.resolveAttachments?.()
    return attachments === undefined ? undefined : this.dependencies.resolveImageAccess?.(attachments, ref)
  }

  constructor(private readonly dependencies: DeepSeekAdapterOptions<C>) {
    super()
    this.files = dependencies.resolveFiles?.() ?? new DeepSeekFileStore()
  }

  override providerInfo(provider: string) { return { id: provider, name: this.dependencies.providerName ?? 'DeepSeek' } }
  override providerRetryPolicy(_provider: string) { return this.dependencies.options().retryPolicy }
  override async listModels(provider: string) {
    return this.dependencies.discoverModels?.(provider) ?? []
  }
  override async resolveModel(provider: string, model: string, signal?: AbortSignal) {
    return modelInfo(await this.connection(signal), provider, model)
  }
  override imageRequestPricing(_provider: string, model: string) {
    return imagePricing(this.dependencies.options(), model, this.imageAccess)
  }
  override imageRequestTarget(_provider: string, model: string, image: ImageAttachmentRef) {
    const entry = this.dependencies.options().models.find(entry => entry.id === model)
    if (entry === undefined) throw new LlmError(`DeepSeek model "${model}" has no declared image projection`, 'UNKNOWN_MODEL')
    return resolveRequestImageTarget(entry, image)
  }
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const connection = await this.connection(signal)
    this.dependencies.admit?.(connection, model)
    return { model: modelInfo(connection, provider, model), stream: options => this.generate(options, connection) }
  }
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const connection = this.dependencies.options()
    this.dependencies.admit?.(connection, options.model)
    return this.generate(options, connection)
  }

  private connection(signal: AbortSignal | undefined): Promise<C> {
    return this.dependencies.connect?.(signal) ?? Promise.resolve(this.dependencies.options())
  }

  private async * generate(options: GenerateOptions, connection: C): AsyncGenerator<StreamChunk> {
    const consumer = new AbortController()
    const signal = options.signal === undefined ? consumer.signal : AbortSignal.any([consumer.signal, options.signal])
    using watchdog = idleWatchdog(signal, connection.streamIdleTimeoutMs, 'MESSAGES_IDLE')
    const startedAt = Date.now()
    const sessionId = options.sessionId === undefined ? undefined : String(options.sessionId)
    const baseURL = redactEndpointUrl(connection.baseURL)
    const wire: DeepSeekWireObservation = {}
    const iterator = this.request(options, connection, watchdog.signal, () => { watchdog.pulse() }, startedAt, baseURL, wire)
    const diagData = (): Record<string, unknown> => ({
      provider: options.provider,
      model: options.model,
      baseURL,
      ...options.purpose === undefined ? {} : { purpose: options.purpose },
      ...wire.httpStatus === undefined ? {} : { httpStatus: wire.httpStatus },
      ...wire.ttfbMs === undefined ? {} : { ttfbMs: wire.ttfbMs },
      ...wire.errorBodySnippet === undefined ? {} : { errorBodySnippet: wire.errorBodySnippet },
    })
    try {
      while (true) {
        const next = await watchdog.next(iterator)
        if (next.done) {
          this.dependencies.onDiagnostic?.({
            level: 'info',
            event: 'llm.request.completed',
            msg: `DeepSeek request completed (${options.provider}/${options.model})`,
            ...sessionId === undefined ? {} : { sessionId },
            ...wire.requestId === undefined ? {} : { requestId: wire.requestId },
            durationMs: Math.max(0, Date.now() - startedAt),
            data: diagData(),
          })
          return
        }
        yield next.value
      }
    } catch (error) {
      let mapped: LlmError
      let level: 'warn' | 'error' = 'error'
      if (timeoutOf(watchdog.signal, 'MESSAGES_IDLE') !== undefined) {
        mapped = new LlmError('DeepSeek Messages stream idle timeout', 'TIMEOUT', { cause: error })
      } else if (options.signal?.aborted) {
        mapped = new LlmError('DeepSeek Messages request aborted', 'ABORTED', { cause: error })
        level = 'warn'
      } else if (error instanceof LlmError) {
        mapped = error
      } else {
        mapped = new LlmError('DeepSeek Messages transport failed', 'TRANSPORT', { cause: error })
      }
      this.dependencies.onDiagnostic?.({
        level,
        event: level === 'warn' ? 'llm.request.aborted' : 'llm.request.failed',
        msg: `DeepSeek request ${level === 'warn' ? 'aborted' : 'failed'} (${options.provider}/${options.model}): ${mapped.message}`,
        ...sessionId === undefined ? {} : { sessionId },
        ...wire.requestId === undefined ? {} : { requestId: wire.requestId },
        durationMs: Math.max(0, Date.now() - startedAt),
        data: { ...diagData(), failureCode: mapped.code },
        error: mapped,
      })
      throw mapped
    } finally {
      consumer.abort()
      // The abort above owns the socket teardown. A demand the deadline abandoned
      // can stay pending forever, and this generator queues its own return behind
      // that demand, so awaiting the drain would re-hang the settled outcome.
      /* v8 ignore next -- the detached drain only rejects while unwinding an abandoned request. */
      void iterator.return(undefined).catch(() => {})
    }
  }

  private async * request(
    options: GenerateOptions,
    connection: C,
    signal: AbortSignal,
    activity: () => void,
    startedAt: number,
    baseURL: string,
    wire: DeepSeekWireObservation,
  ): AsyncGenerator<StreamChunk> {
    signal.throwIfAborted()
    const { messages, versions } = await prepareImages(
      options.messages, connection, options.model, this.dependencies.resolveAttachments?.(), this.imageAccess, signal,
    )
    const auth = await this.dependencies.resolveAuth(connection)
    try {
      const files = new RequestFiles(this.files, {
        baseURL: connection.baseURL, headers: auth.headers,
      },
      connection.filePolicy, connection.filesApiTimeoutMs, signal, activity)
      let inline = false
      while (true) {
        signal.throwIfAborted()
        files.beginAttempt()
        let fileIds: Awaited<ReturnType<typeof prepareFileIds>> | undefined
        if (!inline) {
          try {
            fileIds = await prepareFileIds(messages, versions, files)
          } catch (error) {
            if (!(error instanceof FileResolutionFailure)) throw error
            inline = true
            continue
          }
        }
        const history = inline ? inlineImages(messages, versions, connection) : messages
        const body = serialize(options, connection, history, versions, this.imageAccess, (reason) => {
          this.dependencies.onReplayDegrade?.({ provider: options.provider, model: options.model, reason })
        }, fileIds)
        const extensions = await prepareRequestExtensions(body as Readonly<Record<string, DeepSeekLlmApiJson>>, {
          signal,
          ...options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) },
          ...options.purpose === undefined ? {} : { purpose: options.purpose },
        }, this.dependencies.prepareExtensions, (fields, error) => {
          this.dependencies.onExtensionsOmitted?.({ provider: options.provider, model: options.model, fields, error })
        }, (error) => {
          this.dependencies.onExtensionsUnaccepted?.({ provider: options.provider, model: options.model, error })
        })
        signal.throwIfAborted()
        const betas = [
          ...fileIds !== undefined && fileIds.size > 0 ? [MESSAGES_FILES_BETA] : [],
          ...body.messages.some(message => message.content.some(block => block.type === 'tool_addition' || block.type === 'tool_removal'))
            ? [MESSAGES_TOOL_CHANGES_BETA]
            : [],
        ]
        this.dependencies.onDiagnostic?.({
          level: 'info',
          event: 'llm.request.start',
          msg: `DeepSeek request started (${options.provider}/${options.model})`,
          ...options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) },
          data: {
            provider: options.provider,
            model: options.model,
            baseURL,
            ...options.purpose === undefined ? {} : { purpose: options.purpose },
          },
        })
        const response = await fetch(`${messagesApiRoot(connection.baseURL)}/messages`, {
          method: 'POST', signal, body: extensions.payload, redirect: 'error',
          headers: {
            ...attributionHeaders(),
            'content-type': 'application/json', 'accept': 'text/event-stream',
            ...auth.headers,
            'anthropic-version': '2023-06-01',
            ...betas.length === 0 ? {} : { 'anthropic-beta': betas.join(',') },
            'x-deepseek-harness-user-id': this.dependencies.resolveUserId(),
            ...options.sessionId === undefined ? {} : { 'x-deepseek-harness-session-id': String(options.sessionId) },
            ...options.purpose === 'compaction' ? { 'x-deepseek-harness-compact': '1' } : {},
          },
        })
        wire.httpStatus = response.status
        wire.ttfbMs = Math.max(0, Date.now() - startedAt)
        wire.requestId = responseCorrelationId(response.headers)
        if (!response.ok) {
          const text = await response.text()
          if (text.length > 0) {
            wire.errorBodySnippet = text.length > 1024 ? `${text.slice(0, 1024)}...[truncated]` : text
          }
          let raw: unknown
          try { raw = JSON.parse(text) } catch (_nonJsonGatewayError) {
            // HTTP status is authoritative when a gateway does not return JSON.
          }
          const detail = providerErrorDetail(raw)
          if (await files.retry(detail)) continue
          const failure = providerError(raw, response.status, response.headers)
          const message = files.errorMessage(response.status, failure.message, detail)
          throw new LlmError(message, failure.code, { ...failure.failure, cause: new Error(text) })
        }
        await extensions.accept()
        if (response.body === null) throw new LlmError('DeepSeek Messages returned no response body', 'EMPTY_RESPONSE')
        yield* translate(parseSse(response.body, activity), options.model)
        return
      }
    } catch (error) {
      if (auth.onRequestError !== undefined) {
        let mapped: unknown
        try { mapped = await auth.onRequestError(error) }
        catch (_credentialUpdateFailed) { throw error }
        throw mapped
      }
      throw error
    }
  }
}
