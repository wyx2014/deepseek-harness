import { describe, expect, it } from 'vitest'
import { findDesktopProtocolAction, parseDesktopProtocolUrl } from '../src/protocol-url.ts'

const CODE_32 = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
const CODE_128 = `${CODE_32}_${CODE_32}-${CODE_32}_0123456789abcde`.slice(0, 128)
const CODE_ALT = '0123456789abcdef_GHIJKLMNOP-qrstuvwx'

describe('parseDesktopProtocolUrl', () => {
  it.each([
    'dsh://open',
    'dsh://open/',
    'DSH://open',
    'DSH://open/',
  ])('parses open action: %s', (raw) => {
    expect(parseDesktopProtocolUrl(raw)).toEqual({ kind: 'open' })
  })

  it.each([
    [`dsh://auth?code=${CODE_32}`, CODE_32],
    [`dsh://auth/?code=${CODE_32}`, CODE_32],
    [`dsh://auth?code=${CODE_128}`, CODE_128],
    [`DSH://auth/?code=${CODE_ALT}`, CODE_ALT],
  ])('parses valid auth action (%s)', (raw, expectedCode) => {
    expect(parseDesktopProtocolUrl(raw)).toEqual({ kind: 'auth', code: expectedCode })
  })

  it.each([
    '',
    '--updated',
    '/opt/tp-cowork/tp-cowork',
    `https://auth?code=${CODE_32}`,
    `dsh-app://auth?code=${CODE_32}`,
    `dsh:auth?code=${CODE_32}`,
    'dsh://',
    'dsh://[::1',
    'dsh://unknown',
    'dsh://OPEN',
    'dsh://open//',
    'dsh://open/extra',
    'dsh://open?',
    'dsh://open?foo=1',
    'dsh://open#',
    'dsh://open#frag',
    'dsh://user@open',
    'dsh://open:80',
    ' dsh://open',
    'dsh://open ',
    'dsh://auth',
    'dsh://auth/',
    'dsh://auth?',
    'dsh://auth?code=',
    `dsh://AUTH?code=${CODE_32}`,
    `dsh://auth/callback?code=${CODE_32}`,
    `dsh://auth//?code=${CODE_32}`,
    `dsh://auth?token=${CODE_32}`,
    `dsh://auth?CODE=${CODE_32}`,
    `dsh://auth?code=${CODE_32}&extra=1`,
    `dsh://auth?code=${CODE_32}&code=${CODE_ALT}`,
    `dsh://auth?code=${CODE_32}&`,
    `dsh://auth?code=${CODE_32}#`,
    `dsh://auth?code=${CODE_32}#frag`,
    `dsh://user:pass@auth?code=${CODE_32}`,
    `dsh://auth:443?code=${CODE_32}`,
    `dsh://auth?code=${'a'.repeat(31)}`,
    `dsh://auth?code=${'a'.repeat(129)}`,
    `dsh://auth?code=${CODE_32}!`,
    `dsh://auth?code=${CODE_32}+`,
    `dsh://auth?code=${CODE_32}.`,
    `dsh://auth?code=${CODE_32}=`,
    `dsh://auth?code=${'a'.repeat(31)}%61`,
    ` dsh://auth?code=${CODE_32}`,
    `dsh://auth?code=${CODE_32}\n`,
  ])('rejects unknown or malformed input: %j', (raw) => {
    expect(parseDesktopProtocolUrl(raw)).toBeUndefined()
  })
})

describe('findDesktopProtocolAction', () => {
  it('returns undefined when argv has no valid dsh:// URL', () => {
    expect(findDesktopProtocolAction(['tp-cowork', '--updated', 'dsh://auth?code=short', 'https://example.com'])).toBeUndefined()
  })

  it('finds open and auth actions among ordinary flags', () => {
    expect(findDesktopProtocolAction(['tp-cowork', '--flag', 'dsh://open/'])).toEqual({ kind: 'open' })
    expect(findDesktopProtocolAction(['tp-cowork', '--flag', `dsh://auth?code=${CODE_32}`])).toEqual({ kind: 'auth', code: CODE_32 })
  })

  it('prefers auth over open and keeps the latest valid auth code', () => {
    expect(findDesktopProtocolAction(['tp-cowork', 'dsh://open', `dsh://auth?code=${CODE_32}`])).toEqual({ kind: 'auth', code: CODE_32 })
    expect(findDesktopProtocolAction(['tp-cowork', `dsh://auth?code=${CODE_32}`, 'dsh://open'])).toEqual({ kind: 'auth', code: CODE_32 })
    expect(findDesktopProtocolAction([
      'tp-cowork',
      `dsh://auth?code=${CODE_32}`,
      'dsh://auth?code=invalid',
      `dsh://auth/?code=${CODE_ALT}`,
    ])).toEqual({ kind: 'auth', code: CODE_ALT })
  })
})
