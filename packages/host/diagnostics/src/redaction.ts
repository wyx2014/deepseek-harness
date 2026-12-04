/**
 * Precision secret redaction (redactionVersion: 2), UTF-16 code-point truncation,
 * and structured error serialization shared across Main, Host, Renderer, and MCP logs.
 */

import { inspect } from 'node:util'
import { DEFAULT_MAX_ENTRY_CHARS, type DiagnosticErrorInfo } from './types.ts'

const REDACTED = '[REDACTED]'
const TRUNCATED_SUFFIX = '...[truncated]'
const MAX_ERROR_CAUSE_DEPTH = 8
const MAX_OBJECT_DEPTH = 8

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu

const JSON_AUTH_HEADER_RE = /("(?:authorization|proxy-authorization)"\s*:\s*")((?:Bearer|Basic|Digest|Token)\s+)?(?:[^"\\]|\\.)*"/giu
const TEXT_AUTH_SCHEME_RE = /(\b(?:Authorization|Proxy-Authorization)\s*[:=]\s*["']?)(Bearer|Basic|Digest|Token)\s+[^\s"',;}\])]+/giu
const TEXT_AUTH_RAW_RE = new RegExp(
  '((?:^|[{,\\s])(?:Authorization|Proxy-Authorization)\\s*:\\s*)'
  + '(?!(?:Bearer|Basic|Digest|Token)\\b)(?!\\[REDACTED\\])'
  + '([^\\s"\',;}\\])][^\\r\\n"\',;}\\])]*)',
  'gimu',
)
const STANDALONE_BEARER_RE = /\b(Bearer)\s+(?!\[REDACTED\])[a-z0-9._~+/=-]{8,}/giu

const JSON_HEADER_SECRET_RE = /("(?:cookie|set-cookie|x-api-key|x_api_key)"\s*:\s*")(?:[^"\\]|\\.)*"/giu
const TEXT_COOKIE_HEADER_RE = /((?:^|[\r\n])\s*(?:Set-Cookie|Cookie|x-api-key)\s*:\s*)(?!\[REDACTED\])(\S[^\r\n]*)/gimu
const INLINE_HEADER_SECRET_RE = /(\b(?:Set-Cookie|Cookie|x-api-key)\s*[:=]\s*)(?!\[REDACTED\])([^\s"',}\])][^\r\n"',}\])]*)/giu

const URL_USERINFO_RE = /\b(https?|wss?|socks5h?|ftp):\/\/[^/\s@?#]+@/giu
const URL_SENSITIVE_QUERY_RE = new RegExp(
  '([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|passwd|signature|sig|auth|jwt)=)'
  + '(?!\\[REDACTED\\])([^&#\\s"\'<>\\)\\]]*)',
  'giu',
)

const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{12,}\b/gu
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/gu

const NAMED_SECRET_KEYS_PATTERN = [
  'apiKey',
  'api_key',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'secret',
  'clientSecret',
  'client_secret',
  'password',
  'passwd',
  'privateKey',
  'private_key',
  'managementToken',
  'management_token',
  'authToken',
  'auth_token',
  'bearerToken',
  'sessionToken',
  'session_token',
].join('|')

const JSON_NAMED_SECRET_RE = new RegExp(
  `((?:["'])(?:${NAMED_SECRET_KEYS_PATTERN})(?:["'])\\s*:\\s*)(["'])(?:[^"'\\\\]|\\\\.)*\\2`,
  'giu',
)
const KV_QUOTED_SECRET_RE = new RegExp(
  `(^|[\\s,{;(])((?:${NAMED_SECRET_KEYS_PATTERN})\\s*[:=]\\s*)(["'])(?:[^"'\\\\]|\\\\.)*\\3`,
  'gimu',
)
const KV_UNQUOTED_SECRET_RE = new RegExp(
  `(^|[\\s,{;(])((?:${NAMED_SECRET_KEYS_PATTERN})\\s*[:=]\\s*)(?!["'])(?!\\[REDACTED\\])([^\\s,"';}\\])]+)`,
  'gimu',
)

const SENSITIVE_OBJECT_KEYS = new Set<string>([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x_api_key',
  'apikey',
  'api_key',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'secret',
  'clientsecret',
  'client_secret',
  'password',
  'passwd',
  'privatekey',
  'private_key',
  'managementtoken',
  'management_token',
  'authtoken',
  'auth_token',
  'bearertoken',
  'sessiontoken',
  'session_token',
])

const SENSITIVE_QUERY_KEYS = new Set<string>([
  'token',
  'access_token',
  'refresh_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'password',
  'passwd',
  'signature',
  'sig',
  'auth',
  'jwt',
])

/**
 * Truncate text to at most `maxCodePoints` Unicode scalar values without splitting UTF-16 surrogate pairs.
 * @param text - Input text to bound.
 * @param maxCodePoints - Positive integer ceiling on retained Unicode code points.
 * @returns The original text when within budget, or a code-point-safe prefix followed by `...[truncated]`.
 */
export function truncateCodePoints(text: string, maxCodePoints: number = DEFAULT_MAX_ENTRY_CHARS): string {
  if (maxCodePoints <= 0) return TRUNCATED_SUFFIX
  if (text.length <= maxCodePoints) return text
  let count = 0
  let index = 0
  while (index < text.length) {
    const codePoint = text.codePointAt(index) as number
    const step = codePoint > 0xffff ? 2 : 1
    if (count >= maxCodePoints) {
      return `${text.slice(0, index)}${TRUNCATED_SUFFIX}`
    }
    count += 1
    index += step
  }
  return text
}

/**
 * Apply redactionVersion 2 rules to arbitrary log or session text.
 * Preserves diagnostic identifiers (`code`, `errCode`, `osCode`, `httpStatus`, `sessionId`,
 * `turnId`, `requestId`, `traceId`, UUIDs, and SHA-256 digests) while masking credentials.
 * @param text - Raw text to redact.
 * @returns Text with recognized credential values replaced by `[REDACTED]`.
 */
export function maskSecrets(text: string): string {
  if (text.length === 0) return text
  let result = text
  result = result.replace(PEM_PRIVATE_KEY_RE, REDACTED)
  result = result.replace(JSON_AUTH_HEADER_RE, (_match, prefix: string, scheme: string | undefined) => (
    `${prefix}${scheme ?? ''}${REDACTED}"`
  ))
  result = result.replace(TEXT_AUTH_SCHEME_RE, `$1$2 ${REDACTED}`)
  result = result.replace(TEXT_AUTH_RAW_RE, `$1${REDACTED}`)
  result = result.replace(STANDALONE_BEARER_RE, `$1 ${REDACTED}`)
  result = result.replace(JSON_HEADER_SECRET_RE, `$1${REDACTED}"`)
  result = result.replace(TEXT_COOKIE_HEADER_RE, `$1${REDACTED}`)
  result = result.replace(INLINE_HEADER_SECRET_RE, `$1${REDACTED}`)
  result = result.replace(URL_USERINFO_RE, `$1://${REDACTED}@`)
  result = result.replace(URL_SENSITIVE_QUERY_RE, `$1${REDACTED}`)
  result = result.replace(SK_KEY_RE, REDACTED)
  result = result.replace(JWT_RE, REDACTED)
  result = result.replace(JSON_NAMED_SECRET_RE, `$1$2${REDACTED}$2`)
  result = result.replace(KV_QUOTED_SECRET_RE, `$1$2$3${REDACTED}$3`)
  result = result.replace(KV_UNQUOTED_SECRET_RE, `$1$2${REDACTED}`)
  return result
}

/**
 * Redact credentials from a URL string while retaining scheme, host, port, and non-sensitive query parameters.
 * @param rawUrl - Candidate URL or endpoint string.
 * @returns Sanitized URL safe for logs and environment snapshots.
 */
export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const hadCredentials = parsed.username.length > 0 || parsed.password.length > 0
    if (hadCredentials) {
      parsed.username = ''
      parsed.password = ''
    }
    const keys = [...new Set([...parsed.searchParams.keys()])]
    for (const key of keys) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, REDACTED)
      }
    }
    let formatted = parsed.toString()
    if (hadCredentials) {
      formatted = formatted.replace(/^(https?|wss?|socks5h?|ftp):\/\//iu, `$1://${REDACTED}@`)
    }
    return maskSecrets(formatted.replaceAll('%5BREDACTED%5D', REDACTED))
  } catch (_invalidUrl) {
    return maskSecrets(rawUrl)
  }
}

/**
 * Redact and bound arbitrary JSON-like structured data for log records and environment snapshots.
 * @param value - Arbitrary structured input.
 * @param maxStringChars - Per-string code-point limit applied after redaction.
 * @returns JSON-safe value with sensitive fields and tokens redacted.
 */
export function redactStructuredValue(value: unknown, maxStringChars: number = DEFAULT_MAX_ENTRY_CHARS): unknown {
  return redactNode(value, maxStringChars, 0, new WeakSet<object>())
}

function redactNode(value: unknown, maxStringChars: number, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return value
  }
  if (typeof value === 'string') {
    return truncateCodePoints(maskSecrets(value), maxStringChars)
  }
  if (typeof value === 'bigint') {
    return value.toString()
  }
  if (value instanceof Error) {
    return serializeError(value, maxStringChars)
  }
  if (typeof value !== 'object') {
    return truncateCodePoints(maskSecrets(inspect(value, { depth: 1, breakLength: Infinity })), maxStringChars)
  }
  if (seen.has(value)) return '[Circular]'
  if (depth >= MAX_OBJECT_DEPTH) return '[MaxDepth]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map(item => redactNode(item, maxStringChars, depth + 1, seen))
  }
  const output: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue
    if (SENSITIVE_OBJECT_KEYS.has(key.toLowerCase())) {
      output[key] = typeof entry === 'boolean' ? entry : REDACTED
      continue
    }
    output[key] = redactNode(entry, maxStringChars, depth + 1, seen)
  }
  return output
}

function readStringProperty(record: object, key: string): string | undefined {
  const value: unknown = Reflect.get(record, key)
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readCodeProperty(record: object): string | undefined {
  const value: unknown = Reflect.get(record, 'code')
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function formatCauseChain(cause: unknown, maxChars: number): string | undefined {
  if (cause === undefined) return undefined
  const parts: string[] = []
  const seen = new Set<object>()
  const visit = (current: unknown, depth: number): void => {
    if (current === undefined || depth > MAX_ERROR_CAUSE_DEPTH) return
    if (typeof current === 'object' && current !== null) {
      if (seen.has(current)) {
        parts.push('[Circular cause]')
        return
      }
      seen.add(current)
    }
    if (current instanceof Error) {
      const code = readCodeProperty(current)
      const syscall = readStringProperty(current, 'syscall')
      const hostname = readStringProperty(current, 'hostname')
      const address = readStringProperty(current, 'address')
      const port: unknown = Reflect.get(current, 'port')
      const meta = [
        code === undefined ? undefined : `code=${code}`,
        syscall === undefined ? undefined : `syscall=${syscall}`,
        hostname === undefined ? undefined : `hostname=${hostname}`,
        address === undefined ? undefined : `address=${address}`,
        typeof port === 'number' ? `port=${String(port)}` : undefined,
      ].filter((item): item is string => item !== undefined)
      const head = `${current.name}: ${current.message}${meta.length > 0 ? ` (${meta.join(', ')})` : ''}`
      parts.push(head)
      if (current instanceof AggregateError) {
        for (const inner of current.errors) visit(inner, depth + 1)
      }
      if (current.cause !== undefined) visit(current.cause, depth + 1)
      return
    }
    parts.push(typeof current === 'string' ? current : inspect(current, { depth: 1, breakLength: Infinity }))
  }
  visit(cause, 0)
  return truncateCodePoints(maskSecrets(parts.join(' <- ')), maxChars)
}

/**
 * Convert an unknown thrown error or diagnostic error object into a redacted, bounded structure
 * preserving `name`, `message`, `code`, `osCode`, `syscall`, nested `cause` chain, and `stack`.
 * @param error - Thrown value or structured error descriptor.
 * @param maxChars - Per-field code-point limit applied after redaction.
 * @returns Redacted structured error facts.
 */
export function serializeError(error: unknown, maxChars: number = DEFAULT_MAX_ENTRY_CHARS): DiagnosticErrorInfo {
  if (error instanceof Error) {
    const code = readCodeProperty(error)
    const osCode = readStringProperty(error, 'osCode')
      ?? (code !== undefined && /^[A-Z][A-Z0-9_]+$/u.test(code) && readStringProperty(error, 'syscall') !== undefined ? code : undefined)
    const syscall = readStringProperty(error, 'syscall')
    const cause = formatCauseChain(
      error instanceof AggregateError && error.cause === undefined ? error.errors : error.cause,
      maxChars,
    )
    return {
      name: error.name,
      message: truncateCodePoints(maskSecrets(error.message), maxChars),
      ...code === undefined ? {} : { code },
      ...osCode === undefined ? {} : { osCode },
      ...syscall === undefined ? {} : { syscall },
      ...cause === undefined ? {} : { cause },
      ...error.stack === undefined ? {} : { stack: truncateCodePoints(maskSecrets(error.stack), maxChars) },
    }
  }
  if (typeof error === 'object' && error !== null) {
    const name = readStringProperty(error, 'name')
    const message = readStringProperty(error, 'message') ?? inspect(error, { depth: 1, breakLength: Infinity })
    const code = readCodeProperty(error)
    const osCode = readStringProperty(error, 'osCode')
    const syscall = readStringProperty(error, 'syscall')
    const rawCause: unknown = Reflect.get(error, 'cause')
    const cause = formatCauseChain(rawCause, maxChars)
    const stack = readStringProperty(error, 'stack')
    return {
      ...name === undefined ? {} : { name },
      message: truncateCodePoints(maskSecrets(message), maxChars),
      ...code === undefined ? {} : { code },
      ...osCode === undefined ? {} : { osCode },
      ...syscall === undefined ? {} : { syscall },
      ...cause === undefined ? {} : { cause },
      ...stack === undefined ? {} : { stack: truncateCodePoints(maskSecrets(stack), maxChars) },
    }
  }
  return {
    message: truncateCodePoints(maskSecrets(String(error)), maxChars),
  }
}

/**
 * Format a Date as ISO-8601 carrying the host's local numeric timezone offset (`YYYY-MM-DDTHH:mm:ss.sss±HH:MM`).
 * @param date - Instant to format.
 * @returns Local-offset ISO-8601 timestamp string.
 */
export function formatLocalIso(date: Date = new Date()): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absOffset = Math.abs(offsetMinutes)
  const offsetHours = Math.floor(absOffset / 60)
  const offsetMins = absOffset % 60
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
    + `${sign}${pad(offsetHours)}:${pad(offsetMins)}`
}

/**
 * Format the local calendar date segment used in rolling JSONL filenames (`YYYY-MM-DD`).
 * @param date - Instant whose local date determines the daily log filename.
 * @returns `YYYY-MM-DD` string.
 */
export function localDateStamp(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
