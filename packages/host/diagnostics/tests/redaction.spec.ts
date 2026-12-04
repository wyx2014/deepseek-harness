import { describe, expect, it } from 'vitest'
import {
  formatLocalIso,
  localDateStamp,
  maskSecrets,
  redactStructuredValue,
  sanitizeUrlForLog,
  serializeError,
  truncateCodePoints,
} from '../src/redaction.ts'

describe('maskSecrets (redactionVersion: 2)', () => {
  it('masks Authorization, Proxy-Authorization, Bearer, Cookie, Set-Cookie, and x-api-key headers', () => {
    const input = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456',
      'Proxy-Authorization: Basic dXNlcjpwYXNz',
      'Authorization: raw-unschemed-secret-value',
      '{"authorization": "Bearer sk-1234567890abcdef", "proxy-authorization": "Digest opaque123", "x-api-key": "my-header-key"}',
      '{"authorization": "unschemed-json-token"}',
      'Cookie: session=abc123; csrf=xyz789',
      'Set-Cookie: sid=secret-cookie; HttpOnly; Path=/',
      'x-api-key: key-from-header',
      'standalone Bearer abcdef1234567890 token',
    ].join('\n')

    const masked = maskSecrets(input)
    expect(masked).toContain('Authorization: Bearer [REDACTED]')
    expect(masked).toContain('Proxy-Authorization: Basic [REDACTED]')
    expect(masked).toContain('Authorization: [REDACTED]')
    expect(masked).toContain('"authorization": "Bearer [REDACTED]"')
    expect(masked).toContain('"authorization": "[REDACTED]"')
    expect(masked).toContain('"proxy-authorization": "Digest [REDACTED]"')
    expect(masked).toContain('"x-api-key": "[REDACTED]"')
    expect(masked).toContain('Cookie: [REDACTED]')
    expect(masked).toContain('Set-Cookie: [REDACTED]')
    expect(masked).toContain('x-api-key: [REDACTED]')
    expect(masked).toContain('standalone Bearer [REDACTED] token')
    expect(masked).not.toContain('dXNlcjpwYXNz')
    expect(masked).not.toContain('secret-cookie')
    expect(masked).not.toContain('my-header-key')
    expect(masked).not.toContain('raw-unschemed-secret-value')
  })

  it('masks URL userinfo, sensitive query params, sk- keys, JWTs, PEM keys, and named credential pairs', () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAtestsecretline1',
      'MIIEowIBAAKCAQEAtestsecretline2',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n')
    const input = [
      'http://alice:superpass@proxy.corp.local:8080/api?api_key=abc123&model=deepseek-chat&token=tok999&sig=sign1',
      'sk-proj-AbCdEf1234567890',
      'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      pem,
      '{"apiKey": "k1", "refresh_token": "r1", "clientSecret": "cs1", "password": "p1"}',
      'access_token=tok_plain; managementToken="mgmt_secret"; authToken=\'auth_secret\'',
    ].join('\n')

    const masked = maskSecrets(input)
    expect(masked).toContain('http://[REDACTED]@proxy.corp.local:8080/api?api_key=[REDACTED]&model=deepseek-chat&token=[REDACTED]&sig=[REDACTED]')
    expect(masked).not.toContain('superpass')
    expect(masked).not.toContain('sk-proj-AbCdEf1234567890')
    expect(masked).not.toContain('eyJhbGciOiJSUzI1NiJ9')
    expect(masked).not.toContain('testsecretline1')
    expect(masked).toContain('"apiKey": "[REDACTED]"')
    expect(masked).toContain('"refresh_token": "[REDACTED]"')
    expect(masked).toContain('"clientSecret": "[REDACTED]"')
    expect(masked).toContain('"password": "[REDACTED]"')
    expect(masked).toContain('access_token=[REDACTED]')
    expect(masked).toContain('managementToken="[REDACTED]"')
    expect(masked).toContain("authToken='[REDACTED]'")
  })

  it('never mis-redacts error codes, HTTP status, session/turn/request/trace IDs, UUIDs, or SHA-256 digests', () => {
    const sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    const uuid = '550e8400-e29b-41d4-a716-446655440000'
    const safe = [
      'code=500',
      'code: ENOENT',
      '"code": "TRANSPORT"',
      'errCode=ECONNRESET',
      'osCode=ETIMEDOUT',
      'httpStatus=502',
      `sessionId=${uuid}`,
      'turnId=turn_01JABC123456',
      'requestId=req_9876543210abcdef',
      'traceId=4bf92f3577b34da6a3ce929d0e0e4736',
      `sha256=${sha256}`,
      'exitCode=127',
    ].join(' | ')

    expect(maskSecrets(safe)).toBe(safe)
    expect(maskSecrets('')).toBe('')
  })
})

describe('truncateCodePoints', () => {
  it('bounds strings by Unicode code points without splitting UTF-16 surrogate pairs', () => {
    expect(truncateCodePoints('abc', 0)).toBe('...[truncated]')
    expect(truncateCodePoints('hello', 10)).toBe('hello')
    expect(truncateCodePoints('abcdef', 3)).toBe('abc...[truncated]')
    const emoji = '😀😁😂😃😄'
    expect(truncateCodePoints(emoji, 5)).toBe(emoji)
    const cut = truncateCodePoints(emoji, 3)
    expect(cut).toBe('😀😁😂...[truncated]')
    // Confirm no lone surrogate exists in the truncated prefix.
    expect(Array.from(cut).every(ch => ch.codePointAt(0)! < 0xd800 || ch.codePointAt(0)! > 0xdfff)).toBe(true)
  })
})

describe('sanitizeUrlForLog', () => {
  it('masks userinfo and sensitive query parameters while retaining host, path, and safe params', () => {
    expect(sanitizeUrlForLog('https://user:pass@api.example.com:8443/v1/chat?api_key=secret&model=deepseek-chat&token=abc'))
      .toBe('https://[REDACTED]@api.example.com:8443/v1/chat?api_key=[REDACTED]&model=deepseek-chat&token=[REDACTED]')
    expect(sanitizeUrlForLog('https://api.example.com/v1/models?limit=10'))
      .toBe('https://api.example.com/v1/models?limit=10')
    expect(sanitizeUrlForLog('not a url with sk-1234567890abcdef'))
      .toBe('not a url with [REDACTED]')
  })
})

describe('redactStructuredValue and serializeError', () => {
  it('redacts sensitive object keys, nested errors, bigints, symbols, circular references, and deep nesting', () => {
    const circular: Record<string, unknown> = { ok: true, apiKey: 'sk-should-hide', secret: true, absent: undefined }
    circular.self = circular
    let deep: Record<string, unknown> = { leaf: 'value' }
    for (let i = 0; i < 10; i += 1) deep = { child: deep }

    const inner = Object.assign(new Error('connect ETIMEDOUT with sk-1234567890abcdef'), {
      code: 'ETIMEDOUT',
      syscall: 'connect',
      hostname: 'api.example.com',
      address: '10.0.0.1',
      port: 443,
    })
    const outer = new Error('request failed', { cause: inner })

    const redacted = redactStructuredValue({
      num: 42,
      bool: false,
      nil: null,
      big: 123n,
      sym: Symbol('tag'),
      arr: ['Bearer secret12345678', 1],
      err: outer,
      circular,
      deep,
    }) as Record<string, unknown>

    expect(redacted.num).toBe(42)
    expect(redacted.bool).toBe(false)
    expect(redacted.nil).toBeNull()
    expect(redacted.big).toBe('123')
    expect(redacted.sym).toBe('Symbol(tag)')
    expect(redacted.arr).toEqual(['Bearer [REDACTED]', 1])
    expect(redacted.circular).toMatchObject({ ok: true, apiKey: '[REDACTED]', secret: true, self: '[Circular]' })
    expect(Object.hasOwn(redacted.circular as object, 'absent')).toBe(false)
    expect(JSON.stringify(redacted.deep)).toContain('[MaxDepth]')
    expect(redacted.err).toMatchObject({
      name: 'Error',
      message: 'request failed',
    })
    expect((redacted.err as { cause: string }).cause).toContain(
      'code=ETIMEDOUT, syscall=connect, hostname=api.example.com, address=10.0.0.1, port=443',
    )
    expect((redacted.err as { cause: string }).cause).not.toContain('sk-1234567890abcdef')
  })

  it('serializes AggregateError, circular causes, plain error-like objects, numeric codes, and primitives', () => {
    const cyclicA = new Error('cycle A')
    const cyclicB = new Error('cycle B', { cause: cyclicA })
    Object.defineProperty(cyclicA, 'cause', { value: cyclicB })
    const serializedCyclic = serializeError(cyclicA)
    expect(serializedCyclic.cause).toContain('[Circular cause]')

    const agg = new AggregateError([new Error('sub1'), 'plain-cause'], 'aggregate failure')
    const serializedAgg = serializeError(agg)
    expect(serializedAgg.cause).toContain('sub1')
    expect(serializedAgg.cause).toContain('plain-cause')

    const nestedAggWrapper = new Error('outer', { cause: new AggregateError([new Error('leaf')], 'nested') })
    expect(serializeError(nestedAggWrapper).cause).toContain('leaf')

    let deepChain = new Error('depth-0')
    for (let i = 1; i <= 10; i += 1) deepChain = new Error(`depth-${String(i)}`, { cause: deepChain })
    expect(serializeError(deepChain).cause).toContain('depth-9')

    const stringCauseErr = new Error('str-cause', { cause: 'plain string cause' })
    delete (stringCauseErr as { stack?: string }).stack
    const serializedNoStack = serializeError(stringCauseErr)
    expect(serializedNoStack.cause).toBe('plain string cause')
    expect(serializedNoStack.stack).toBeUndefined()

    const sysErr = Object.assign(new Error('open failed'), { code: 'EACCES', syscall: 'open' })
    expect(serializeError(sysErr)).toMatchObject({ code: 'EACCES', osCode: 'EACCES', syscall: 'open' })

    const plainObj = serializeError({
      name: 'CustomError',
      message: 'failed with api_key=abc123',
      code: 503,
      osCode: 'EHOSTUNREACH',
      syscall: 'connect',
      cause: 404,
      stack: 'at handler (Bearer token12345678)',
    })
    expect(plainObj).toMatchObject({
      name: 'CustomError',
      message: 'failed with api_key=[REDACTED]',
      code: '503',
      osCode: 'EHOSTUNREACH',
      syscall: 'connect',
      cause: '404',
      stack: 'at handler (Bearer [REDACTED])',
    })

    expect(serializeError({ detail: 'no message field' })).toEqual({ message: "{ detail: 'no message field' }" })
    expect(serializeError('Bearer rawstring12345')).toEqual({ message: 'Bearer [REDACTED]' })
  })
})

describe('local timestamp helpers', () => {
  it('formats local ISO-8601 timestamps with numeric offset and calendar date stamps', () => {
    const sample = new Date(2026, 3, 21, 9, 5, 7, 42)
    expect(localDateStamp(sample)).toBe('2026-04-21')
    expect(formatLocalIso(sample)).toMatch(/^2026-04-21T09:05:07\.042[+-]\d{2}:\d{2}$/u)
    const east = new Date(2026, 3, 21, 9, 5, 7, 42)
    east.getTimezoneOffset = () => -480
    expect(formatLocalIso(east)).toBe('2026-04-21T09:05:07.042+08:00')
    const west = new Date(2026, 3, 21, 9, 5, 7, 42)
    west.getTimezoneOffset = () => 300
    expect(formatLocalIso(west)).toBe('2026-04-21T09:05:07.042-05:00')
    expect(formatLocalIso()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/u)
    expect(localDateStamp()).toMatch(/^\d{4}-\d{2}-\d{2}$/u)
  })
})
