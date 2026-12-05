/** Precision secret redaction (redactionVersion: 2), safe code-point truncation, and error serialization. */

import { inspect } from 'node:util'
import { DIAG_DEFAULTS, type DiagnosticErrorInfo } from './types.ts'

const [REDACTED, TRUNCATED_SUFFIX] = ['[REDACTED]', '...[truncated]']
const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu
const JSON_AUTH_RE = /("(?:authorization|proxy-authorization)"\s*:\s*")((?:Bearer|Basic|Digest|Token)\s+)?(?:[^"\\]|\\.)*"/giu
const TEXT_AUTH_SCHEME_RE = /(\b(?:Authorization|Proxy-Authorization)\s*[:=]\s*["']?)(Bearer|Basic|Digest|Token)\s+[^\s"',;}\])\\]+/giu
const TEXT_AUTH_RAW_RE = new RegExp('((?:^|[{,\\s])(?:Authorization|Proxy-Authorization)\\s*:\\s*)(?!(?:Bearer|Basic|Digest|Token)\\b)(?!\\[REDACTED\\])([^\\s"\',;}\\]\\)\\\\][^\\r\\n"\',;}\\]\\)\\\\]*)', 'gimu')
const STANDALONE_BEARER_RE = /\b(Bearer)\s+(?!\[REDACTED\])[a-z0-9._~+/=-]{8,}/giu
const JSON_HDR_RE = /("(?:cookie|set-cookie|x-api-key|x_api_key)"\s*:\s*")(?:[^"\\]|\\.)*"/giu
const TEXT_COOKIE_RE = /((?:^|[\r\n])\s*(?:Set-Cookie|Cookie|x-api-key)\s*:\s*)(?!\[REDACTED\])(\S[^\r\n]*)/gimu
const INLINE_HDR_RE = /(\b(?:Set-Cookie|Cookie|x-api-key)\s*[:=]\s*)(?!\[REDACTED\])([^\s"',}\])\\][^\r\n"',}\])\\]*)/giu
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*):\/\/[^/\s@?#"'\\]+@/giu
const URL_QUERY_RE = new RegExp('([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|passwd|signature|sig|auth|jwt)=)(?!\\[REDACTED\\])([^&#\\s"\'<>\\)\\]\\\\]*)', 'giu')
const TOKEN_LITERAL_RE = new RegExp('\\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]+|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{4,}\\.[A-Za-z0-9_-]{4,}\\.[A-Za-z0-9_-]{4,}|eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{16,})\\b', 'gu')
const TWO_PART_TOK_RE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}$/u
// Bounded linear-time KV scanners avoid O(N^2) backtracking on long unstructured strings.
const JSON_KV_RE = /(["'])([A-Za-z0-9_-]{1,80})\1(\s*:\s*)(["'])((?:[^"'\\]|\\.)*)\4/gu
const KV_QUOTED_RE = /(^|[\s,{;("'-])([A-Za-z0-9_]{1,80})(\s*[:=]\s*)(["'])((?:[^"'\\]|\\.)*)\4/gmu
const KV_UNQUOTED_RE = /(^|[\s,{;("'-])([A-Za-z0-9_]{1,80})(\s*[:=]\s*)(?!["'])(?!\[REDACTED\])([^\s,"';}\])\\]+)/gmu

const EXACT_KEYS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x_api_key', 'secret'])
const KEY_SUFFIXES = ['apikey', 'api_key', 'accesskey', 'access_key', 'secretkey', 'secret_key', 'secretaccesskey', 'secret_access_key', 'accesstoken', 'access_token', 'refreshtoken', 'refresh_token', 'clientsecret', 'client_secret', 'password', 'passwd', 'passphrase', 'privatekey', 'private_key', 'managementtoken', 'management_token', 'authtoken', 'auth_token', 'bearertoken', 'bearer_token', 'sessiontoken', 'session_token', '_token', '_secret'] as const
const QUERY_KEYS = new Set(['token', 'access_token', 'refresh_token', 'api_key', 'apikey', 'key', 'secret', 'password', 'passwd', 'signature', 'sig', 'auth', 'jwt'])

const isSensitiveKey = (key: string, bareToken: boolean): boolean => {
  const lower = key.toLowerCase()
  return EXACT_KEYS.has(lower) || (bareToken && lower === 'token') || KEY_SUFFIXES.some(s => lower.endsWith(s))
}
const shouldMaskKv = (key: string, value: string): boolean => {
  const lower = key.toLowerCase()
  return lower !== 'authorization' && lower !== 'proxy-authorization'
    && (isSensitiveKey(lower, false) || (lower === 'token' && TWO_PART_TOK_RE.test(value)))
}

/**
 * Truncate text to at most `maxCodePoints` Unicode scalar values without splitting surrogate pairs.
 * @param text - Input text.
 * @param maxCodePoints - Maximum scalar values before suffixing `...[truncated]`.
 * @returns Bounded text.
 */
export function truncateCodePoints(text: string, maxCodePoints: number = DIAG_DEFAULTS.maxEntryChars): string {
  if (maxCodePoints <= 0) return TRUNCATED_SUFFIX
  if (text.length <= maxCodePoints) return text
  let [count, index] = [0, 0]
  while (index < text.length) {
    const step = (text.codePointAt(index) as number) > 0xffff ? 2 : 1
    if (count >= maxCodePoints) return `${text.slice(0, index)}${TRUNCATED_SUFFIX}`
    count += 1; index += step
  }
  return text
}

/**
 * Apply redactionVersion 2 rules while preserving diagnostic IDs and codes.
 * @param text - Raw input text.
 * @returns Redacted text.
 */
export function maskSecrets(text: string): string {
  if (text.length === 0) return text
  return text.replace(PEM_RE, REDACTED)
    .replace(JSON_AUTH_RE, (_m, prefix: string, scheme: string | undefined) => `${prefix}${scheme ?? ''}${REDACTED}"`)
    .replace(TEXT_AUTH_SCHEME_RE, `$1$2 ${REDACTED}`).replace(TEXT_AUTH_RAW_RE, `$1${REDACTED}`)
    .replace(STANDALONE_BEARER_RE, `$1 ${REDACTED}`).replace(JSON_HDR_RE, `$1${REDACTED}"`)
    .replace(TEXT_COOKIE_RE, `$1${REDACTED}`).replace(INLINE_HDR_RE, `$1${REDACTED}`)
    .replace(URL_USERINFO_RE, `$1://${REDACTED}@`).replace(URL_QUERY_RE, `$1${REDACTED}`).replace(TOKEN_LITERAL_RE, REDACTED)
    .replace(JSON_KV_RE, (m, kq: string, k: string, sep: string, vq: string, v: string) =>
      shouldMaskKv(k, v) ? `${kq}${k}${kq}${sep}${vq}${REDACTED}${vq}` : m)
    .replace(KV_QUOTED_RE, (m, lead: string, k: string, sep: string, q: string, v: string) =>
      shouldMaskKv(k, v) ? `${lead}${k}${sep}${q}${REDACTED}${q}` : m)
    .replace(KV_UNQUOTED_RE, (m, lead: string, k: string, sep: string, v: string) =>
      shouldMaskKv(k, v) ? `${lead}${k}${sep}${REDACTED}` : m)
}

/**
 * Redact credentials from a URL while retaining scheme, host, port, and safe query params.
 * @param rawUrl - Candidate URL.
 * @returns Sanitized URL.
 */
export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const hadCreds = parsed.username.length > 0 || parsed.password.length > 0
    if (hadCreds) { parsed.username = ''; parsed.password = '' }
    for (const k of new Set(parsed.searchParams.keys())) { if (QUERY_KEYS.has(k.toLowerCase())) parsed.searchParams.set(k, REDACTED) }
    let out = parsed.toString()
    if (hadCreds) out = out.replace(/^([a-z][a-z0-9+.-]*):\/\//iu, `$1://${REDACTED}@`)
    return maskSecrets(out.replaceAll('%5BREDACTED%5D', REDACTED))
  } catch (_invalidUrl) { return maskSecrets(rawUrl) }
}

/**
 * Redact and bound arbitrary JSON-like structured data.
 * @param value - Input value.
 * @param maxStringChars - Per-string cap.
 * @param maxDepth - Traversal depth cap.
 * @returns Redacted JSON-safe value.
 */
export function redactStructuredValue(value: unknown, maxStringChars: number = DIAG_DEFAULTS.maxEntryChars, maxDepth = 8): unknown {
  const visit = (v: unknown, depth: number, seen: WeakSet<object>): unknown => {
    if (v === null || v === undefined || typeof v === 'boolean' || typeof v === 'number') return v
    if (typeof v === 'string') return truncateCodePoints(maskSecrets(v), maxStringChars)
    if (typeof v === 'bigint') return v.toString()
    if (v instanceof Error) return serializeError(v, maxStringChars)
    if (typeof v !== 'object') return truncateCodePoints(maskSecrets(inspect(v, { depth: 1, breakLength: Infinity })), maxStringChars)
    if (seen.has(v)) return '[Circular]'
    if (depth >= maxDepth) return '[MaxDepth]'
    seen.add(v)
    if (Array.isArray(v)) return v.map(item => visit(item, depth + 1, seen))
    const out: Record<string, unknown> = {}
    for (const [k, entry] of Object.entries(v)) {
      if (entry !== undefined) out[k] = isSensitiveKey(k, true) ? (typeof entry === 'boolean' ? entry : REDACTED) : visit(entry, depth + 1, seen)
    }
    return out
  }
  return visit(value, 0, new WeakSet<object>())
}

const readStr = (rec: object, key: string): string | undefined => { const v: unknown = Reflect.get(rec, key); return typeof v === 'string' && v.length > 0 ? v : undefined }
const readCode = (rec: object): string | undefined => {
  const v: unknown = Reflect.get(rec, 'code')
  return typeof v === 'string' && v.length > 0 ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined)
}

function formatCauseChain(cause: unknown, maxChars: number): string | undefined {
  if (cause === undefined) return undefined
  const [parts, seen]: [string[], Set<object>] = [[], new Set()]
  const visit = (cur: unknown, depth: number): void => {
    if (cur === undefined || depth > 8) return
    if (typeof cur === 'object' && cur !== null) { if (seen.has(cur)) { parts.push('[Circular cause]'); return }; seen.add(cur) }
    if (cur instanceof Error) {
      const [meta, code] = [[] as string[], readCode(cur)]
      if (code !== undefined) meta.push(`code=${code}`)
      for (const f of ['syscall', 'hostname', 'address'] as const) { const v = readStr(cur, f); if (v !== undefined) meta.push(`${f}=${v}`) }
      const port: unknown = Reflect.get(cur, 'port')
      if (typeof port === 'number') meta.push(`port=${String(port)}`)
      parts.push(`${cur.name}: ${cur.message}${meta.length > 0 ? ` (${meta.join(', ')})` : ''}`)
      if (cur instanceof AggregateError) for (const inner of cur.errors) visit(inner, depth + 1)
      if (cur.cause !== undefined) visit(cur.cause, depth + 1)
      return
    }
    parts.push(typeof cur === 'string' ? cur : inspect(cur, { depth: 1, breakLength: Infinity }))
  }
  visit(cause, 0); return truncateCodePoints(maskSecrets(parts.join(' <- ')), maxChars)
}

/**
 * Convert an unknown thrown error or descriptor into redacted structured facts.
 * @param error - Thrown value.
 * @param maxChars - Per-field cap.
 * @returns Redacted error descriptor.
 */
export function serializeError(error: unknown, maxChars: number = DIAG_DEFAULTS.maxEntryChars): DiagnosticErrorInfo {
  if (typeof error !== 'object' || error === null) return { message: truncateCodePoints(maskSecrets(String(error)), maxChars) }
  const isErr = error instanceof Error
  const name = isErr ? error.name : readStr(error, 'name')
  const rawMessage = isErr ? error.message : (readStr(error, 'message') ?? inspect(error, { depth: 1, breakLength: Infinity }))
  const [code, syscall] = [readCode(error), readStr(error, 'syscall')]
  const osCode = readStr(error, 'osCode')
    ?? (isErr && code !== undefined && /^[A-Z][A-Z0-9_]+$/u.test(code) && syscall !== undefined ? code : undefined)
  const rawCause: unknown = isErr && error instanceof AggregateError && error.cause === undefined ? error.errors : Reflect.get(error, 'cause')
  const [cause, stack] = [formatCauseChain(rawCause, maxChars), isErr ? error.stack : readStr(error, 'stack')]
  return {
    ...name === undefined ? {} : { name }, message: truncateCodePoints(maskSecrets(rawMessage), maxChars),
    ...code === undefined ? {} : { code }, ...osCode === undefined ? {} : { osCode },
    ...syscall === undefined ? {} : { syscall }, ...cause === undefined ? {} : { cause },
    ...stack === undefined ? {} : { stack: truncateCodePoints(maskSecrets(stack), maxChars) },
  }
}

/**
 * Format a Date as local-offset ISO-8601 (`YYYY-MM-DDTHH:mm:ss.sss±HH:MM`).
 * @param date - Instant (defaults to now).
 * @returns Local-offset ISO string.
 */
export function formatLocalIso(date: Date = new Date()): string {
  const [pad, offset] = [(v: number, w = 2): string => String(v).padStart(w, '0'), -date.getTimezoneOffset()]
  const abs = Math.abs(offset)
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  return `${localDateStamp(date)}T${time}${offset >= 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/**
 * Format the local calendar date segment used in rolling JSONL filenames (`YYYY-MM-DD`).
 * @param date - Instant (defaults to now).
 * @returns Date stamp.
 */
export const localDateStamp = (date: Date = new Date()): string =>
  `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
