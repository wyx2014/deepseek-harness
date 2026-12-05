import type { Config } from './index.ts'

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
 * Remove configured transport credentials and URL query values from an MCP failure before reporting it.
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
 * Clone an MCP failure into a redacted Error preserving stack, cause chain, and error codes.
 * @param error - Raw error.
 * @param config - MCP server config.
 * @param depth - Cause recursion cap.
 * @returns Redacted Error instance.
 */
export function sanitizeMcpErrorForDiagnostics(error: unknown, config: Config, depth = 3): Error {
  if (!(error instanceof Error)) return new Error(sanitizeMcpText(String(error), config, 4096))
  const cause = depth > 0 && error.cause !== undefined ? sanitizeMcpErrorForDiagnostics(error.cause, config, depth - 1) : undefined
  const cloned = new Error(sanitizeMcpText(error.message, config, 4096), cause === undefined ? undefined : { cause })
  cloned.name = error.name
  if (typeof error.stack === 'string') cloned.stack = sanitizeMcpText(error.stack, config, 4096)
  const src = error as Error & { code?: unknown; errno?: unknown; syscall?: unknown; status?: unknown }
  const dst = cloned as Error & { code?: string | number; errno?: number; syscall?: string; status?: number }
  if (typeof src.code === 'string' || typeof src.code === 'number') dst.code = src.code
  if (typeof src.errno === 'number') dst.errno = src.errno
  if (typeof src.syscall === 'string') dst.syscall = src.syscall
  if (typeof src.status === 'number') dst.status = src.status
  return cloned
}
