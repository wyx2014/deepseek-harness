import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Config } from '../src/index.ts'
import { sanitizeMcpError, sanitizeMcpText, serializeMcpError } from '../src/redact.ts'
import { publicToolName, syncTools } from '../src/tools.ts'

const { mockConnect, mockClose, mockListTools, mockCallTool, mockProtocolEra, MockClient, instances } = vi.hoisted(() => {
  const [mockConnect, mockClose] = [vi.fn<() => Promise<void>>(), vi.fn<() => Promise<void>>()]
  const mockListTools = vi.fn<() => Promise<{ tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }>>()
  const mockCallTool = vi.fn<() => Promise<{ content: Array<{ type: 'text'; text: string }> }>>()
  const mockProtocolEra = vi.fn<() => 'modern' | 'legacy' | undefined>()
  class MockClient {
    transport: object | undefined = {}
    onclose: (() => void) | undefined
    onerror: ((error: unknown) => void) | undefined
    connect = mockConnect; close = mockClose; listTools = mockListTools; callTool = mockCallTool
    getServerCapabilities = () => ({ tools: {} }); getProtocolEra = mockProtocolEra
    getInstructions(): string | undefined { return undefined }
    constructor() { instances.push(this) }
  }
  const instances: MockClient[] = []
  return { mockConnect, mockClose, mockListTools, mockCallTool, mockProtocolEra, MockClient, instances }
})

vi.mock('@modelcontextprotocol/client', async importOriginal => ({ ...await importOriginal<typeof import('@modelcontextprotocol/client')>(), Client: MockClient, StreamableHTTPClientTransport: vi.fn(function () { return { close: () => Promise.resolve() } }) }))
vi.mock('@modelcontextprotocol/client/stdio', () => ({ StdioClientTransport: vi.fn(function () { return { close: () => Promise.resolve() } }) }))
import { startConnection } from '../src/connection.ts'

afterEach(() => {
  vi.restoreAllMocks(); mockConnect.mockReset(); mockClose.mockReset()
  mockListTools.mockReset(); mockCallTool.mockReset(); mockProtocolEra.mockReset(); instances.length = 0
})

describe('MCP diagnostics', () => {
  it('redacts credentials while preserving stack, cause, and error codes, and logs onerror and tool failures via ctx.logger', async () => {
    const cfg: Config = { serverName: 'demo', transport: 'stdio', command: 'node', args: [], env: { API_TOKEN: 'Bearer secret-token-123' }, cwd: process.cwd(), toolCallTimeoutMs: 5000, failOnStartupError: false }
    const err = Object.assign(new Error('outer Bearer secret-token-123', { cause: new Error('mid https://mcp.example/api?token=abc', { cause: new Error('root secret-token-123') }) }), { code: 'ECONNRESET', errno: -54, syscall: 'read', status: 502 })
    const serialized = serializeMcpError(err, cfg, 1)
    expect(serialized.message).not.toContain('secret-token-123')
    expect(serialized).toMatchObject({ code: 'ECONNRESET', errno: -54, syscall: 'read', status: 502 })
    expect(serialized.cause?.message).toContain('?[REDACTED]')
    expect(serialized.cause?.cause).toBeUndefined()
    const stackless = Object.assign(new Error('ns'), { code: 429 }); delete (stackless as { stack?: string }).stack
    expect(serializeMcpError(stackless, cfg).code).toBe(429)
    expect(serializeMcpError('raw secret-token-123', cfg).message).toContain('[REDACTED]')
    expect([sanitizeMcpError('raw', cfg), sanitizeMcpText('https://host/p?k=1', cfg)]).toEqual(['MCP request failed', 'https://host/p?[REDACTED]'])

    const ctx = new Context()
    const entries: Array<{ type: string; msg: string; detail: Record<string, unknown> | undefined }> = []
    ctx.logger.exporter({
      levels: { default: LoggerLevel.WARN },
      export: (message) => {
        entries.push({ type: message.type, msg: String(message.args[0]), detail: message.args[1] as Record<string, unknown> | undefined })
      },
    })
    await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime)
    mockConnect.mockResolvedValue(undefined); mockClose.mockImplementation(async () => { instances.at(-1)?.onclose?.() })
    mockProtocolEra.mockReturnValue('modern')
    mockListTools.mockResolvedValue({ tools: [{ name: 'ping', inputSchema: { type: 'object' } }] })
    mockCallTool
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'pong' }] })
      .mockRejectedValueOnce(new SdkError(SdkErrorCode.RequestTimeout, 'timed out secret-val'))
      .mockRejectedValueOnce(new Error('boom2 secret-val'))
      .mockImplementationOnce(() => Promise.reject(new Error('aborted secret-val')))

    const stdioCfg: Config = { serverName: 'stdio-srv', transport: 'stdio', command: 'node', args: [], env: { TOKEN: 'secret-val' }, cwd: process.cwd(), toolCallTimeoutMs: 5000, failOnStartupError: false }
    const handle = startConnection(ctx, stdioCfg, { enabled: false, initialDelayMs: 10, maxDelayMs: 50, maxAttempts: 1 })
    await handle.ready
    const active = instances[0]!
    active.onerror?.(Object.assign(new Error('gw fail secret-val'), { statusCode: 503 }))
    active.onerror?.('non-object')
    const [agent, ping] = [{ id: brandString<SessionId>('sess-mcp-1') } as Agent, publicToolName('stdio-srv', 'ping')]
    expect((await ctx.tools.execute({ signal: new AbortController().signal, callId: ToolCallId('m1'), name: ping, arguments: {}, agent })).isError).toBe(false)
    expect((await ctx.tools.execute({ signal: new AbortController().signal, callId: ToolCallId('m2'), name: ping, arguments: {} })).isError).toBe(true)
    expect((await ctx.tools.execute({ signal: new AbortController().signal, callId: ToolCallId('m3'), name: ping, arguments: {}, agent })).isError).toBe(true)
    const ac = new AbortController()
    mockCallTool.mockImplementationOnce(() => { ac.abort(); return Promise.reject(new Error('cancelled')) })
    // Drain the 4th queued rejection first so the abort rejection runs next.
    expect((await ctx.tools.execute({ signal: new AbortController().signal, callId: ToolCallId('m4'), name: ping, arguments: {} })).isError).toBe(true)
    expect((await ctx.tools.execute({ signal: ac.signal, callId: ToolCallId('m5'), name: ping, arguments: {} })).isError).toBe(true)
    await handle.dispose()
    active.onerror?.(new Error('after-dispose'))

    expect(entries.some(e => e.type === 'warn' && e.msg.includes('transport error') && e.detail?.httpStatus === 503)).toBe(true)
    expect(entries.some(e => e.type === 'error' && e.msg.includes('timed out') && e.detail?.timedOut === true && e.detail?.timeoutMs === 5000)).toBe(true)
    expect(entries.some(e => e.type === 'error' && e.msg.includes('tools/call "ping" failed') && e.detail?.sessionId === 'sess-mcp-1')).toBe(true)
    expect(entries.some(e => e.type === 'warn' && e.msg.includes('tools/call "ping" failed') && e.detail?.aborted === true)).toBe(true)
    expect(JSON.stringify(entries)).not.toContain('secret-val')

    const rawClient = {
      getServerCapabilities: () => ({ tools: {} }),
      listTools: vi.fn().mockRejectedValueOnce(new Error('list boom')).mockResolvedValueOnce({ tools: [{ name: 't1', inputSchema: { type: 'object' } }] }),
      callTool: vi.fn().mockRejectedValueOnce(new Error('call boom')),
    } as never
    await expect(syncTools(rawClient, ctx, { serverName: 'raw', toolCallTimeoutMs: 1000, registrationFailure: 'throw' }, new Map())).rejects.toThrow('list boom')
    await syncTools(rawClient, ctx, { serverName: 'raw', toolCallTimeoutMs: 1000, registrationFailure: 'throw' }, new Map())
    await ctx.tools.execute({ signal: new AbortController().signal, callId: ToolCallId('r1'), name: publicToolName('raw', 't1'), arguments: {} })
    expect(entries.some(e => e.type === 'warn' && e.msg.includes('tools/list failed'))).toBe(true)
    await ctx.fiber.dispose()
  })
})
