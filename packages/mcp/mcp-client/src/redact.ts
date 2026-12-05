import type { Config } from './index.ts'

/** Redacted, JSON-serializable MCP error record suitable for `ctx.logger` `%o` output. */
export interface McpDiagnosticError {
  name?: string
  message: string
  code?: string | number
  errno?: number
  syscall?: string
  status?: number
  stack?: string
  cause?: McpDiagnosticError
}

/**
 * Remove configured transport credentials and URL query values from raw MCP text.
 * @param text - Raw text.
 * @param config - MCP server config.
 * @param maxLength - Output length cap.
 * @returns Redacted text.
 */
export function sanitizeMcpText(text: string, config: Config, maxLength = 4096): string {
  const values = config.transport === 'stdio' ? Object.values(config.env) : Object.values(config.headers)
  if (config.transport === 'streamable-http') {
    try { values.push(...new URL(config.url).searchParams.values()) } catch (_invalidUrl) { /* ignore malformed url */ }
  }
  values.push(...values.filter(v => /^Bearer\s+/i.test(v)).map(v => v.replace(/^Bearer\s+/i, '')))
  let out = text
  for (const value of values.filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (const candidate of [value, encodeURIComponent(value), encodeURI(value)]) out = out.split(candidate).join('[REDACTED]')
  }
  return out.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, '$1?[REDACTED]').slice(0, maxLength)
}

/**
 * Remove configured transport credentials and URL query values from an MCP failure.
 * @param error - Raw failure.
 * @param config - MCP server config.
 * @param includeName - Retain Error class name prefix.
 * @returns Redacted error string.
 */
export function sanitizeMcpError(error: unknown, config: Config, includeName = true): string {
  const message = error instanceof Error ? (includeName ? `${error.name}: ${error.message}` : error.message) : 'MCP request failed'
  return sanitizeMcpText(message, config, 1000)
}

/**
 * Serialize an MCP failure into a redacted plain object preserving stack, cause, and codes.
 * @param error - Raw failure.
 * @param config - MCP server config.
 * @param depth - Max cause recursion depth.
 * @returns Redacted error record.
 */
export function serializeMcpError(error: unknown, config: Config, depth = 3): McpDiagnosticError {
  if (!(error instanceof Error)) return { message: sanitizeMcpText(String(error), config, 4096) }
  const out: McpDiagnosticError = { name: error.name, message: sanitizeMcpText(error.message, config, 4096) }
  const meta = error as Error & { code?: unknown; errno?: unknown; syscall?: unknown; status?: unknown }
  if (typeof meta.code === 'string' || typeof meta.code === 'number') out.code = meta.code
  if (typeof meta.errno === 'number') out.errno = meta.errno
  if (typeof meta.syscall === 'string') out.syscall = meta.syscall
  if (typeof meta.status === 'number') out.status = meta.status
  if (typeof error.stack === 'string') out.stack = sanitizeMcpText(error.stack, config, 4096)
  if (depth > 0 && error.cause !== undefined) out.cause = serializeMcpError(error.cause, config, depth - 1)
  return out
}
