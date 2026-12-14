/** Pure `dsh://` custom-protocol URL parser and argv scanner; never logs URLs or handoff codes. */

const PROTOCOL_AUTH_CODE = /^[A-Za-z0-9_-]{32,128}$/u

/** Supported `dsh://` custom-protocol actions handled by the Desktop shell. */
export type DesktopProtocolAction =
  | { readonly kind: 'open' }
  | { readonly kind: 'auth'; readonly code: string }

/**
 * Parse and strictly validate a single `dsh://` custom-protocol URL.
 * Accepts only `dsh://open`, `dsh://open/`, `dsh://auth?code=<value>`, and `dsh://auth/?code=<value>`
 * where `<value>` matches `/^[A-Za-z0-9_-]{32,128}$/`.
 * @param raw - Untrusted URL string from an OS protocol launch or event.
 * @returns the validated action, or undefined for any unknown or malformed input.
 */
export function parseDesktopProtocolUrl(raw: string): DesktopProtocolAction | undefined {
  if (!/^dsh:\/\//iu.test(raw) || /\s/u.test(raw) || /[\x00-\x1f]/u.test(raw)) return undefined
  let parsed: URL
  try { parsed = new URL(raw) }
  catch (_error) { /* Non-URL arguments and malformed protocol strings are ignored without logging. */ return undefined }
  if (parsed.protocol !== 'dsh:' || parsed.username !== '' || parsed.password !== '' || parsed.port !== ''
    || parsed.hash !== '' || raw.includes('#') || (parsed.pathname !== '' && parsed.pathname !== '/')) return undefined
  if (parsed.hostname === 'open') {
    return parsed.search === '' && !raw.includes('?') ? { kind: 'open' } : undefined
  }
  if (parsed.hostname === 'auth') {
    const entries = [...parsed.searchParams.entries()]
    if (entries.length !== 1 || entries[0]?.[0] !== 'code') return undefined
    const code = entries[0][1]
    if (!PROTOCOL_AUTH_CODE.test(code) || parsed.search !== `?code=${code}`) return undefined
    return { kind: 'auth', code }
  }
  return undefined
}

/**
 * Scan process or second-instance arguments for a valid `dsh://` protocol action.
 * Prefers the latest valid `auth` action over `open` so auth handoff is not shadowed by extra flags or arguments.
 * @param argv - Command-line arguments from cold start (`process.argv`) or `second-instance`.
 * @returns the matched protocol action, or undefined when no valid `dsh://` URL is present.
 */
export function findDesktopProtocolAction(argv: readonly string[]): DesktopProtocolAction | undefined {
  let matched: DesktopProtocolAction | undefined
  for (const argument of argv) {
    const action = parseDesktopProtocolUrl(argument)
    if (action === undefined) continue
    if (action.kind === 'auth' || matched === undefined) matched = action
  }
  return matched
}
