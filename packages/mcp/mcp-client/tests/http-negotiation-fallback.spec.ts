/**
 * Real Streamable HTTP protocol-negotiation fallback regressions:
 * verifies automatic modern -> legacy fallback on pre-SEP-2549 2026-07-28 servers,
 * preservation of compliant modern 2026-07-28 servers, and strict non-fallback boundaries.
 */

import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { describe, expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import { createMcpHandler, McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { apply, inject, name, type Config } from '../src/index.ts'

interface JsonRpcRequest {
  jsonrpc: string
  id?: string | number
  method: string
  params?: Record<string, unknown>
}

interface RawServerResult {
  url: string
  methods: string[]
  activeRequests: () => number
}

function readJsonBody(request: IncomingMessage): Promise<JsonRpcRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as JsonRpcRequest)
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    request.on('error', reject)
  })
}

function isModernRequest(request: IncomingMessage, body: JsonRpcRequest): boolean {
  if (request.headers['mcp-protocol-version'] === '2026-07-28') return true
  const meta = body.params?.['_meta']
  return typeof meta === 'object' && meta !== null && (meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'] === '2026-07-28'
}

async function startRawHttpMcpServer(
  handler: (request: IncomingMessage, body: JsonRpcRequest, response: ServerResponse) => void | Promise<void>,
): Promise<RawServerResult> {
  const methods: string[] = []
  let inFlight = 0
  const server = createServer((request, response) => {
    inFlight += 1
    response.once('close', () => { inFlight -= 1 })
    if (request.method !== 'POST') {
      response.writeHead(405).end()
      return
    }
    void readJsonBody(request)
      .then(async (body) => {
        methods.push(body.method)
        await handler(request, body, response)
      })
      .catch((error: unknown) => {
        if (!response.headersSent) response.writeHead(500)
        response.end(String(error))
      })
  })
  onTestFinished(async () => {
    server.closeAllConnections()
    const closed: PromiseWithResolvers<void> = Promise.withResolvers()
    server.close((error) => {
      if (error) closed.reject(error)
      else closed.resolve()
    })
    await closed.promise
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('HTTP server did not bind a TCP address')
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    methods,
    activeRequests: () => inFlight,
  }
}

function sendJsonRpcResult(response: ServerResponse, id: string | number | undefined, result: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
}

function sendJsonRpcError(response: ServerResponse, id: string | number | undefined, code: number, message: string): void {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }))
}

async function mountTestContext(): Promise<{ ctx: Context; warns: string[]; errors: string[] }> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const warns: string[] = []
  const errors: string[] = []
  ctx.logger.warn = ((message: unknown) => { warns.push(String(message)) }) as typeof ctx.logger.warn
  ctx.logger.error = ((message: unknown) => { errors.push(String(message)) }) as typeof ctx.logger.error
  return { ctx, warns, errors }
}

function makeHttpConfig(url: string, overrides: Partial<Extract<Config, { transport: 'streamable-http' }>> = {}): Config {
  return {
    transport: 'streamable-http',
    serverName: 'gildata',
    url,
    headers: {},
    toolCallTimeoutMs: 10_000,
    failOnStartupError: true,
    reconnect: { enabled: false },
    ...overrides,
  }
}

describe('Streamable HTTP modern -> legacy negotiation fallback', () => {
  it('auto-falls back to legacy on a pre-SEP-2549 2026-07-28 server omitting ttlMs and cacheScope', async () => {
    const server = await startRawHttpMcpServer((request, body, response) => {
      if (body.method === 'server/discover') {
        sendJsonRpcResult(response, body.id, {
          resultType: 'complete',
          supportedVersions: ['2026-07-28', '2025-11-25'],
          capabilities: { tools: {} },
        })
        return
      }
      if (body.method === 'initialize') {
        sendJsonRpcResult(response, body.id, {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'pre-sep-2549', version: '1.0.0' },
        })
        return
      }
      if (body.method === 'notifications/initialized') {
        response.writeHead(202).end()
        return
      }
      if (body.method === 'tools/list') {
        const tools = [{
          name: 'query_financial_data',
          description: 'Query financial data.',
          inputSchema: { type: 'object', properties: { symbol: { type: 'string' } } },
        }]
        sendJsonRpcResult(
          response,
          body.id,
          isModernRequest(request, body) ? { resultType: 'complete', tools } : { tools },
        )
        return
      }
      if (body.method === 'tools/call') {
        const symbol = (body.params?.['arguments'] as Record<string, unknown> | undefined)?.['symbol']
        sendJsonRpcResult(response, body.id, {
          content: [{ type: 'text', text: `quoted:${String(symbol)}` }],
        })
        return
      }
      sendJsonRpcError(response, body.id, -32601, `Method not found: ${body.method}`)
    })

    const { ctx, warns, errors } = await mountTestContext()
    const fiber = await ctx.plugin({ name, inject, apply }, makeHttpConfig(server.url))

    expect(server.methods).toEqual([
      'server/discover',
      'tools/list',
      'initialize',
      'notifications/initialized',
      'tools/list',
    ])
    expect(ctx.tools.get('mcp__gildata__query_financial_data')).toBeDefined()
    expect(warns.some(line => line.includes('2026-07-28') && line.includes('legacy'))).toBe(true)
    expect(errors).toEqual([])

    const result = await ctx.tools.execute({
      name: 'mcp__gildata__query_financial_data',
      arguments: { symbol: '600519' },
      callId: ToolCallId('fallback-call'),
      signal: new AbortController().signal,
    })
    expect(result).toMatchObject({
      isError: false,
      value: { content: [{ type: 'text', text: 'quoted:600519' }] },
    })
    expect(server.methods.at(-1)).toBe('tools/call')

    await fiber.dispose()
    expect(ctx.tools.get('mcp__gildata__query_financial_data')).toBeUndefined()
    expect(server.activeRequests()).toBe(0)
  })

  it('auto-falls back to legacy when a modern 2026-07-28 server omits resultType from tools/list', async () => {
    const server = await startRawHttpMcpServer((_request, body, response) => {
      if (body.method === 'server/discover') {
        sendJsonRpcResult(response, body.id, {
          resultType: 'complete',
          supportedVersions: ['2026-07-28', '2025-11-25'],
          capabilities: { tools: {} },
        })
        return
      }
      if (body.method === 'initialize') {
        sendJsonRpcResult(response, body.id, {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'missing-result-type', version: '1.0.0' },
        })
        return
      }
      if (body.method === 'notifications/initialized') {
        response.writeHead(202).end()
        return
      }
      if (body.method === 'tools/list') {
        sendJsonRpcResult(response, body.id, {
          tools: [{ name: 'ping', description: 'Ping.', inputSchema: { type: 'object' } }],
        })
        return
      }
      sendJsonRpcError(response, body.id, -32601, `Method not found: ${body.method}`)
    })

    const { ctx, warns, errors } = await mountTestContext()
    const fiber = await ctx.plugin({ name, inject, apply }, makeHttpConfig(server.url))

    expect(server.methods).toEqual([
      'server/discover',
      'tools/list',
      'initialize',
      'notifications/initialized',
      'tools/list',
    ])
    expect(ctx.tools.get('mcp__gildata__ping')).toBeDefined()
    expect(warns.some(line => line.includes('2026-07-28') && line.includes('legacy'))).toBe(true)
    expect(errors).toEqual([])
    await fiber.dispose()
  })

  it('keeps compliant SEP-2549 2026-07-28 Streamable HTTP servers on modern without fallback', async () => {
    const methods: string[] = []
    const handler = createMcpHandler(() => {
      const mcp = new McpServer(
        { name: 'compliant-modern', version: '1.0.0' },
        { capabilities: { tools: {} } },
      )
      mcp.registerTool('ping', { description: 'Replies pong.', inputSchema: z.object({}) }, async (): Promise<CallToolResult> => ({
        content: [{ type: 'text', text: 'pong' }],
      }))
      return mcp
    })
    const handle = toNodeHandler(handler)
    const server = createServer((request, response) => {
      if (request.method === 'POST') {
        const chunks: Buffer[] = []
        request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
        request.on('end', () => {
          const raw = Buffer.concat(chunks)
          try {
            const parsed = JSON.parse(raw.toString('utf8')) as { method?: string }
            if (parsed.method !== undefined) methods.push(parsed.method)
          } catch {
            // Non-JSON bodies are delegated directly to the SDK handler.
          }
        })
      }
      void handle(request as NodeIncomingMessageLike, response)
    })
    onTestFinished(async () => {
      await handler.close()
      server.closeAllConnections()
      const closed: PromiseWithResolvers<void> = Promise.withResolvers()
      server.close((error) => {
        if (error) closed.reject(error)
        else closed.resolve()
      })
      await closed.promise
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('HTTP server did not bind a TCP address')

    const { ctx, warns, errors } = await mountTestContext()
    const fiber = await ctx.plugin({ name, inject, apply }, makeHttpConfig(`http://127.0.0.1:${address.port}/mcp`))

    expect(methods).toContain('server/discover')
    expect(methods).toContain('tools/list')
    expect(methods).not.toContain('initialize')
    expect(warns.some(line => line.includes('falling back to legacy'))).toBe(false)
    expect(errors).toEqual([])

    const result = await ctx.tools.execute({
      name: 'mcp__gildata__ping',
      arguments: {},
      callId: ToolCallId('modern-call'),
      signal: new AbortController().signal,
    })
    expect(result).toMatchObject({
      isError: false,
      value: { content: [{ type: 'text', text: 'pong' }] },
    })
    await fiber.dispose()
  })

  it.each([
    [401, 'server/discover'],
    [403, 'server/discover'],
    [401, 'tools/list'],
    [403, 'tools/list'],
  ] as const)('does not fall back to legacy on HTTP %d during %s', async (status, failOn) => {
    const server = await startRawHttpMcpServer((_request, body, response) => {
      if (body.method === failOn) {
        response.writeHead(status, { 'content-type': 'text/plain' }).end(`HTTP ${status}`)
        return
      }
      if (body.method === 'server/discover') {
        sendJsonRpcResult(response, body.id, {
          resultType: 'complete',
          supportedVersions: ['2026-07-28', '2025-11-25'],
          capabilities: { tools: {} },
        })
        return
      }
      sendJsonRpcError(response, body.id, -32601, `Unexpected method: ${body.method}`)
    })

    const { ctx, warns } = await mountTestContext()
    await expect(apply(ctx, makeHttpConfig(server.url))).rejects.toThrow('initial connection or tool synchronization failed')
    expect(server.methods).not.toContain('initialize')
    expect(warns.some(line => line.includes('falling back to legacy'))).toBe(false)
  })

  it('does not fall back to legacy when server instructions exceed maxInstructionBytes', async () => {
    const server = await startRawHttpMcpServer((_request, body, response) => {
      if (body.method === 'server/discover') {
        sendJsonRpcResult(response, body.id, {
          resultType: 'complete',
          supportedVersions: ['2026-07-28', '2025-11-25'],
          capabilities: { tools: {} },
          instructions: 'x'.repeat(200),
        })
        return
      }
      sendJsonRpcError(response, body.id, -32601, `Unexpected method: ${body.method}`)
    })

    const { ctx, warns } = await mountTestContext()
    await expect(apply(ctx, makeHttpConfig(server.url, { maxInstructionBytes: 32 }))).rejects.toThrow(
      'initial connection or tool synchronization failed',
    )
    expect(server.methods).toEqual(['server/discover'])
    expect(warns.some(line => line.includes('falling back to legacy'))).toBe(false)
  })

  it('does not fall back to legacy on duplicate tool names or tool registration conflicts', async () => {
    const server = await startRawHttpMcpServer((_request, body, response) => {
      if (body.method === 'server/discover') {
        sendJsonRpcResult(response, body.id, {
          resultType: 'complete',
          supportedVersions: ['2026-07-28', '2025-11-25'],
          capabilities: { tools: {} },
        })
        return
      }
      if (body.method === 'tools/list') {
        sendJsonRpcResult(response, body.id, {
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
          tools: [
            { name: 'dup', description: 'First', inputSchema: { type: 'object' } },
            { name: 'dup', description: 'Second', inputSchema: { type: 'object' } },
          ],
        })
        return
      }
      sendJsonRpcError(response, body.id, -32601, `Unexpected method: ${body.method}`)
    })

    const { ctx, warns } = await mountTestContext()
    await expect(apply(ctx, makeHttpConfig(server.url))).rejects.toThrow('initial connection or tool synchronization failed')
    expect(server.methods).toEqual(['server/discover', 'tools/list'])
    expect(warns.some(line => line.includes('falling back to legacy'))).toBe(false)
  })

  it('does not fall back when versionNegotiation is explicitly legacy or when auto already negotiated legacy', async () => {
    const explicitServer = await startRawHttpMcpServer((_request, body, response) => {
      if (body.method === 'initialize') {
        sendJsonRpcResult(response, body.id, {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'broken-legacy', version: '1.0.0' },
        })
        return
      }
      if (body.method === 'notifications/initialized') {
        response.writeHead(202).end()
        return
      }
      if (body.method === 'tools/list') {
        sendJsonRpcResult(response, body.id, { invalid: true })
        return
      }
      sendJsonRpcError(response, body.id, -32601, `Method not found: ${body.method}`)
    })

    const explicitCtx = await mountTestContext()
    await expect(apply(explicitCtx.ctx, makeHttpConfig(explicitServer.url, { versionNegotiation: 'legacy' }))).rejects.toThrow(
      'initial connection or tool synchronization failed',
    )
    expect(explicitServer.methods).toEqual(['initialize', 'notifications/initialized', 'tools/list'])
    expect(explicitCtx.warns.some(line => line.includes('falling back to legacy'))).toBe(false)

    const autoLegacyServer = await startRawHttpMcpServer((_request, body, response) => {
      if (body.method === 'server/discover') {
        sendJsonRpcError(response, body.id, -32601, 'Method not found')
        return
      }
      if (body.method === 'initialize') {
        sendJsonRpcResult(response, body.id, {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'legacy-only', version: '1.0.0' },
        })
        return
      }
      if (body.method === 'notifications/initialized') {
        response.writeHead(202).end()
        return
      }
      if (body.method === 'tools/list') {
        sendJsonRpcResult(response, body.id, { invalid: true })
        return
      }
      sendJsonRpcError(response, body.id, -32601, `Method not found: ${body.method}`)
    })

    const autoCtx = await mountTestContext()
    await expect(apply(autoCtx.ctx, makeHttpConfig(autoLegacyServer.url))).rejects.toThrow(
      'initial connection or tool synchronization failed',
    )
    expect(autoLegacyServer.methods).toEqual(['server/discover', 'initialize', 'notifications/initialized', 'tools/list'])
    expect(autoCtx.warns.some(line => line.includes('falling back to legacy'))).toBe(false)
  })

  it('fails without looping when the legacy fallback attempt also returns an invalid tools/list', async () => {
    const server = await startRawHttpMcpServer((request, body, response) => {
      if (body.method === 'server/discover') {
        sendJsonRpcResult(response, body.id, {
          resultType: 'complete',
          supportedVersions: ['2026-07-28', '2025-11-25'],
          capabilities: { tools: {} },
        })
        return
      }
      if (body.method === 'initialize') {
        sendJsonRpcResult(response, body.id, {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'broken-both', version: '1.0.0' },
        })
        return
      }
      if (body.method === 'notifications/initialized') {
        response.writeHead(202).end()
        return
      }
      if (body.method === 'tools/list') {
        sendJsonRpcResult(
          response,
          body.id,
          isModernRequest(request, body) ? { resultType: 'complete', tools: [] } : { invalid: true },
        )
        return
      }
      sendJsonRpcError(response, body.id, -32601, `Method not found: ${body.method}`)
    })

    const { ctx, warns } = await mountTestContext()
    await expect(apply(ctx, makeHttpConfig(server.url))).rejects.toThrow('initial connection or tool synchronization failed')
    expect(server.methods).toEqual([
      'server/discover',
      'tools/list',
      'initialize',
      'notifications/initialized',
      'tools/list',
    ])
    expect(warns.filter(line => line.includes('falling back to legacy'))).toHaveLength(1)
  })
})
