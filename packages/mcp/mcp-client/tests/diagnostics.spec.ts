import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Config } from '../src/index.ts'
import { sanitizeMcpError, sanitizeMcpErrorForDiagnostics, sanitizeMcpText } from '../src/redact.ts'
import { publicToolName, syncTools } from '../src/tools.ts'

const {
  mockConnect, mockClose, mockListTools, mockCallTool, mockProtocolEra, MockClient, instances, stderrStreams,
} = vi.hoisted(() => {
  const mockConnect = vi.fn<() => Promise<void>>()
  const mockClose = vi.fn<() => Promise<void>>()
  const mockListTools = vi.fn<() => Promise<{ tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }>>()
  const mockCallTool = vi.fn<() => Promise<{ content: Array<{ type: 'text'; text: string }> }>>()
  const mockProtocolEra = vi.fn<() => 'modern' | 'legacy' | undefined>()
  const stderrStreams: PassThrough[] = []
  class MockClient {
    transport: object | undefined = {}
    onclose: (() => void) | undefined
    onerror: ((error: unknown) => void) | undefined
    connect = mockConnect
    close = mockClose
    getServerCapabilities = () => ({ tools: {} })
    getProtocolEra = mockProtocolEra
    getInstructions(): string | undefined { return undefined }
    listTools = mockListTools
    callTool = mockCallTool
    constructor() {
      instances.push(this)
    }
  }
  const instances: MockClient[] = []
  return { mockConnect, mockClose, mockListTools, mockCallTool, mockProtocolEra, MockClient, instances, stderrStreams }
})

vi.mock('@modelcontextprotocol/client', async importOriginal => ({
  ...await importOriginal<typeof import('@modelcontextprotocol/client')>(),
  Client: MockClient,
  StreamableHTTPClientTransport: vi.fn(function () { return { close: () => Promise.resolve() } }),
}))

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(function () {
    const stderr = new PassThrough()
    stderrStreams.push(stderr)
    return { stderr, close: () => Promise.resolve() }
  }),
}))

import { startConnection } from '../src/connection.ts'

afterEach(() => {
  vi.restoreAllMocks()
  mockConnect.mockReset()
  mockClose.mockReset()
  mockListTools.mockReset()
  mockCallTool.mockReset()
  mockProtocolEra.mockReset()
  instances.length = 0
  stderrStreams.length = 0
})

describe('MCP diagnostic redaction', () => {
  const stdioConfig: Config = {
    serverName: 'demo',
    transport: 'stdio',
    command: 'node',
    args: [],
    env: { API_TOKEN: 'Bearer secret-token-123' },
    cwd: process.cwd(),
    toolCallTimeoutMs: 5000,
    failOnStartupError: false,
  }

  it('redacts secrets while preserving stack, nested cause, and error codes', () => {
    const rootCause = new Error('root secret-token-123')
    const midCause = new Error('mid https://mcp.example/api?token=abc', { cause: rootCause })
    const err = new Error('outer Bearer secret-token-123', { cause: midCause }) as Error & {
      code?: string | number
      errno?: number
      syscall?: string
      status?: number
    }
    err.code = 'ECONNRESET'
    err.errno = -54
    err.syscall = 'read'
    err.status = 502

    const cloned = sanitizeMcpErrorForDiagnostics(err, stdioConfig, 1) as Error & {
      code?: string | number
      errno?: number
      syscall?: string
      status?: number
    }
    expect(cloned.message).not.toContain('secret-token-123')
    expect(cloned.stack).toBeDefined()
    expect(cloned.code).toBe('ECONNRESET')
    expect(cloned.errno).toBe(-54)
    expect(cloned.syscall).toBe('read')
    expect(cloned.status).toBe(502)
    expect((cloned.cause as Error).message).toContain('?[REDACTED]')
    expect((cloned.cause as Error).cause).toBeUndefined()

    const stackless = new Error('no stack') as Error & { code?: number }
    delete (stackless as { stack?: string }).stack
    stackless.code = 429
    const clonedStackless = sanitizeMcpErrorForDiagnostics(stackless, stdioConfig) as Error & { code?: number }
    expect(clonedStackless.code).toBe(429)

    const fromPrimitive = sanitizeMcpErrorForDiagnostics('raw secret-token-123', stdioConfig)
    expect(fromPrimitive.message).toContain('[REDACTED]')
    expect(sanitizeMcpError('raw non-error', stdioConfig)).toBe('MCP request failed')
    expect(sanitizeMcpText('https://host/p?k=1', stdioConfig)).toBe('https://host/p?[REDACTED]')
  })
})

describe('MCP connection and tool diagnostics', () => {
  async function createCtx() {
    const ctx = new Context()
    const logs: Array<Record<string, unknown>> = []
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    ctx.provide('diagnostics')
    ctx.set('diagnostics', { log: (entry: Record<string, unknown>) => logs.push(entry) })
    return { ctx, logs }
  }

  it('captures rate-limited stdio stderr, transport errors, and tool list/call diagnostics', async () => {
    const { ctx, logs } = await createCtx()
    mockConnect.mockResolvedValue(undefined)
    mockClose.mockImplementation(async () => { instances.at(-1)?.onclose?.() })
    mockProtocolEra.mockReturnValue('modern')
    mockListTools.mockResolvedValue({ tools: [{ name: 'ping', inputSchema: { type: 'object' } }] })
    mockCallTool
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'pong' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'pong2' }] })
      .mockRejectedValueOnce(new Error('boom secret-val'))
      .mockRejectedValueOnce(new Error('boom2 secret-val'))

    const config: Config = {
      serverName: 'stdio-srv',
      transport: 'stdio',
      command: 'node',
      args: [],
      env: { TOKEN: 'secret-val' },
      cwd: process.cwd(),
      toolCallTimeoutMs: 5000,
      failOnStartupError: false,
    }
    const handle = startConnection(ctx, config, { enabled: false, initialDelayMs: 10, maxDelayMs: 50, maxAttempts: 1 })
    await handle.ready

    const stderr = stderrStreams[0]!
    let fakeNow = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)

    // String chunk via emit + Buffer chunk > 4096 chars + CR/empty line + secret redaction.
    stderr.emit('data', 'string-chunk\n')
    stderr.write('hello secret-val\r\n\n')
    stderr.write(Buffer.from('A'.repeat(4150)))
    // Trigger rate limit (> 60 lines in 10s window).
    for (let i = 0; i < 65; i += 1) {
      stderr.write(`line-${String(i)}\n`)
    }
    // Advance beyond rate window so suppression summary emits, then advance again with 0 suppressed.
    fakeNow += 15_000
    stderr.write('after-window\n')
    fakeNow += 15_000
    stderr.write('clean-window\n')
    stderr.write('trailing-without-newline')
    stderr.end()

    // Trigger onerror with HTTP status and without HTTP status.
    const active = instances[0]!
    const errWithStatus = Object.assign(new Error('gateway fail'), { statusCode: 503 })
    active.onerror?.(errWithStatus)
    active.onerror?.('non-object-error')

    // Invoke tool success and failure both with and without agent sessionId.
    const fakeAgent = { id: brandString<SessionId>('sess-mcp-1') } as Agent
    const pingName = publicToolName('stdio-srv', 'ping')
    const okResult = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: ToolCallId('mcp-1'),
      name: pingName,
      arguments: {},
      agent: fakeAgent,
    })
    expect(okResult.isError).toBe(false)

    const okNoAgent = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: ToolCallId('mcp-1b'),
      name: pingName,
      arguments: {},
    })
    expect(okNoAgent.isError).toBe(false)

    const failResult = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: ToolCallId('mcp-2'),
      name: pingName,
      arguments: {},
    })
    expect(failResult.isError).toBe(true)

    const failWithAgent = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: ToolCallId('mcp-2b'),
      name: pingName,
      arguments: {},
      agent: fakeAgent,
    })
    expect(failWithAgent.isError).toBe(true)

    await handle.dispose()
    // Calling onerror after disposal must be ignored.
    active.onerror?.(new Error('after-dispose'))

    expect(logs.some(e => e.event === 'mcp.connect.start')).toBe(true)
    expect(logs.some(e => e.event === 'mcp.connect.completed')).toBe(true)
    expect(logs.some(e => e.event === 'mcp.stderr' && String(e.msg).includes('[REDACTED]'))).toBe(true)
    expect(logs.some(e => e.event === 'mcp.stderr' && e.msg === 'trailing-without-newline')).toBe(true)
    expect(logs.some(e => e.event === 'mcp.stderr.suppressed')).toBe(true)
    expect(logs.some(e => e.event === 'mcp.transport.error' && (e.data as { httpStatus?: number })?.httpStatus === 503)).toBe(true)
    expect(logs.some(e => e.event === 'mcp.tools.list.completed')).toBe(true)
    expect(logs.some(e => e.event === 'mcp.tools.call.completed' && e.sessionId === 'sess-mcp-1')).toBe(true)
    expect(logs.some(e => e.event === 'mcp.tools.call.failed')).toBe(true)

    // Exercise syncTools without redactDiagnosticError option (fallback raw error path).
    const rawLogs: Array<Record<string, unknown>> = []
    ctx.set('diagnostics', { log: (entry: Record<string, unknown>) => rawLogs.push(entry) })
    const rawClient = {
      getServerCapabilities: () => ({ tools: {} }),
      listTools: vi.fn().mockRejectedValueOnce(new Error('list boom')).mockResolvedValueOnce({ tools: [{ name: 't1', inputSchema: { type: 'object' } }] }),
      callTool: vi.fn().mockRejectedValueOnce(new Error('call boom')),
    } as never
    await expect(syncTools(rawClient, ctx, { serverName: 'raw', toolCallTimeoutMs: 1000, registrationFailure: 'throw' }, new Map())).rejects.toThrow('list boom')
    await syncTools(rawClient, ctx, { serverName: 'raw', toolCallTimeoutMs: 1000, registrationFailure: 'throw' }, new Map())
    await ctx.tools.execute({ signal: new AbortController().signal, callId: ToolCallId('raw-1'), name: publicToolName('raw', 't1'), arguments: {} })
    expect(rawLogs.some(e => e.event === 'mcp.tools.list.failed')).toBe(true)
    expect(rawLogs.some(e => e.event === 'mcp.tools.call.failed')).toBe(true)

    await ctx.fiber.dispose()
  })

  it('logs mcp.connect.fallback and mcp.connect.failed with HTTP status and handles missing diagnostics on stderr', async () => {
    const { ctx, logs } = await createCtx()
    mockConnect.mockResolvedValue(undefined)
    mockClose.mockImplementation(async () => { instances.at(-1)?.onclose?.() })
    mockProtocolEra.mockReturnValueOnce('modern').mockReturnValueOnce('legacy')
    mockListTools
      .mockRejectedValueOnce(new SdkError(SdkErrorCode.InvalidResult, 'bad modern response'))
      .mockRejectedValueOnce(Object.assign(new Error('HTTP 502'), { status: 502 }))

    const httpConfig: Config = {
      serverName: 'http-srv',
      transport: 'streamable-http',
      url: 'https://mcp.example.com/rpc',
      headers: {},
      toolCallTimeoutMs: 5000,
      failOnStartupError: false,
    }
    const handle = startConnection(ctx, httpConfig, { enabled: false, initialDelayMs: 10, maxDelayMs: 50, maxAttempts: 1 })
    await handle.ready
    await handle.dispose()

    expect(logs.some(e => e.event === 'mcp.connect.fallback' && e.level === 'warn')).toBe(true)
    expect(logs.some(e => e.event === 'mcp.connect.failed' && (e.data as { httpStatus?: number })?.httpStatus === 502)).toBe(true)

    // Verify stdio stderr emits nothing when diagnostics is absent.
    const plainCtx = new Context()
    await plainCtx.plugin(SystemPrompt)
    await plainCtx.plugin(ToolRuntime)
    mockConnect.mockResolvedValue(undefined)
    mockListTools.mockResolvedValue({ tools: [] })
    const stdioHandle = startConnection(plainCtx, {
      serverName: 'quiet-srv',
      transport: 'stdio',
      command: 'node',
      args: [],
      env: {},
      cwd: process.cwd(),
      toolCallTimeoutMs: 5000,
      failOnStartupError: false,
    }, { enabled: false, initialDelayMs: 10, maxDelayMs: 50, maxAttempts: 1 })
    await stdioHandle.ready
    stderrStreams.at(-1)!.write('ignored without diagnostics\n')
    await stdioHandle.dispose()
    await plainCtx.fiber.dispose()
    await ctx.fiber.dispose()
  })
})
