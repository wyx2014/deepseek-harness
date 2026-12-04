import type { Config } from './index.ts'

function configuredSecretValues(config: Config): string[] {
  const values = config.transport === 'stdio' ? Object.values(config.env) : Object.values(config.headers)
  if (config.transport === 'streamable-http') {
    try {
      values.push(...new URL(config.url).searchParams.values())
    } catch (_invalidUrl) {
      // Invalid URLs are reported without echoing them.
    }
  }
  values.push(...values.filter(value => /^Bearer\s+/i.test(value)).map(value => value.replace(/^Bearer\s+/i, '')))
  return values.filter(Boolean).sort((a, b) => b.length - a.length)
}

/**
 * Remove configured transport credentials and URL query values from raw MCP text.
 * @param text Raw diagnostic or stderr text emitted by an MCP server or transport.
 * @param config Server configuration containing values that must be redacted.
 * @param maxLength Maximum retained UTF-16 length.
 * @returns Redacted text truncated to `maxLength`.
 */
export function sanitizeMcpText(text: string, config: Config, maxLength = 4096): string {
  let out = text
  for (const value of configuredSecretValues(config)) {
    for (const candidate of [value, encodeURIComponent(value), encodeURI(value)]) {
      out = out.split(candidate).join('[REDACTED]')
    }
  }
  return out.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, '$1?[REDACTED]').slice(0, maxLength)
}

/**
 * Remove configured transport credentials and URL query values from an MCP failure before reporting it.
 * @param error Failure returned by the transport or server.
 * @param config Server configuration containing values that must be redacted.
 * @param includeName Whether to retain the error class name in the diagnostic.
 * @returns A diagnostic with credential values removed.
 */
export function sanitizeMcpError(error: unknown, config: Config, includeName = true): string {
  const message = error instanceof Error ? (includeName ? `${error.name}: ${error.message}` : error.message) : 'MCP request failed'
  return sanitizeMcpText(message, config, 1000)
}

/**
 * Clone an MCP failure into a redacted Error preserving stack, cause chain, and error codes for diagnostic logs.
 * @param error Raw error thrown by the MCP SDK or transport.
 * @param config Server configuration containing credential values to scrub.
 * @param depth Remaining recursion depth for nested causes.
 * @returns Redacted Error suitable for structured diagnostic logging.
 */
export function sanitizeMcpErrorForDiagnostics(error: unknown, config: Config, depth = 3): Error {
  if (!(error instanceof Error)) {
    return new Error(sanitizeMcpText(String(error), config, 4096))
  }
  const cause = depth > 0 && error.cause !== undefined
    ? sanitizeMcpErrorForDiagnostics(error.cause, config, depth - 1)
    : undefined
  const cloned = new Error(sanitizeMcpText(error.message, config, 4096), cause === undefined ? undefined : { cause })
  cloned.name = error.name
  if (typeof error.stack === 'string') {
    cloned.stack = sanitizeMcpText(error.stack, config, 4096)
  }
  const extras = error as Error & { code?: unknown; errno?: unknown; syscall?: unknown; status?: unknown }
  const target = cloned as Error & { code?: string | number; errno?: number; syscall?: string; status?: number }
  if (typeof extras.code === 'string' || typeof extras.code === 'number') target.code = extras.code
  if (typeof extras.errno === 'number') target.errno = extras.errno
  if (typeof extras.syscall === 'string') target.syscall = extras.syscall
  if (typeof extras.status === 'number') target.status = extras.status
  return cloned
}
