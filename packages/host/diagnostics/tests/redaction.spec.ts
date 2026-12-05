import { describe, expect, it } from 'vitest'
import {
  formatLocalIso, localDateStamp, maskSecrets, redactStructuredValue, sanitizeUrlForLog, serializeError, truncateCodePoints,
} from '../src/redaction.ts'

describe('redactionVersion 2 helpers', () => {
  it('masks headers, env-prefixed keys, provider/SkillHub tokens, URL userinfo, and preserves JSON escapes + diagnostic codes', () => {
    const masked = maskSecrets([
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456\nProxy-Authorization: Basic dXNlcjpwYXNz\nAuthorization: raw-unschemed-secret-value',
      '{"authorization": "Bearer sk-1234567890abcdef", "proxy-authorization": "Digest opaque123", "x-api-key": "hdr-key", "apiKey": "k1"}',
      '{"authorization": "unschemed-json-token", "token": "dXNlcl8xMjM0NTY.abcdef0123456789xyz", "password": "p1"}',
      'Cookie: session=abc123; csrf=xyz789\nSet-Cookie: sid=secret-cookie; HttpOnly\nx-api-key: key-from-header\nstandalone Bearer abcdef1234567890 token',
      'http://alice:superpass@proxy.corp:8080/api?api_key=abc123&model=deepseek-chat&token=tok999&sig=sign1',
      'postgres://dbuser:pa55word@db.internal:5432/prod\nredis://:redispass@cache.internal:6379/0',
      'OPENAI_API_KEY=openai_plain_secret_value\nDSH_TPCOWORK_API_KEY=relay_launch_key_999\nNEWAPI_MANAGEMENT_TOKEN: mgmt_token_value',
      'GITHUB_TOKEN=ghp_1234567890abcdefghij123456\naws_secret_access_key = aws_secret_val',
      'AKIAIOSFODNN7EXAMPLE xoxb-1234567890-abcdef123456 AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe',
      'eyJ1c2VySWQiOjEyM30.a1b2c3d4e5f6g7h8i9j0\ntoken=dXNlcl8xMjM0NTY.abcdef0123456789xyz',
      'access_token=tok_plain; managementToken="mgmt_secret"; authToken=\'auth_secret\'\necho "password=hunter2"\nmysql --password="hunter2"',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecret\n-----END RSA PRIVATE KEY-----',
    ].join('\n'))
    for (const ok of [
      'Authorization: Bearer [REDACTED]', 'Proxy-Authorization: Basic [REDACTED]', 'Authorization: [REDACTED]',
      '"authorization": "Bearer [REDACTED]"', '"authorization": "[REDACTED]"', '"proxy-authorization": "Digest [REDACTED]"',
      '"apiKey": "[REDACTED]"', 'postgres://[REDACTED]@db.internal:5432/prod', 'redis://[REDACTED]@cache.internal:6379/0',
      'OPENAI_API_KEY=[REDACTED]', 'DSH_TPCOWORK_API_KEY=[REDACTED]', 'NEWAPI_MANAGEMENT_TOKEN: [REDACTED]',
      'GITHUB_TOKEN=[REDACTED]', 'aws_secret_access_key = [REDACTED]', 'echo "password=[REDACTED]"', 'mysql --password="[REDACTED]"',
      'http://[REDACTED]@proxy.corp:8080/api?api_key=[REDACTED]&model=deepseek-chat&token=[REDACTED]&sig=[REDACTED]',
    ]) expect(masked).toContain(ok)
    for (const sec of [
      'dXNlcjpwYXNz', 'secret-cookie', 'hdr-key', 'superpass', 'sk-1234567890abcdef', 'MIIEowIBAAKCAQEAsecret',
      'openai_plain_secret_value', 'relay_launch_key_999', 'mgmt_token_value', 'ghp_1234567890abcdefghij123456',
      'aws_secret_val', 'AKIAIOSFODNN7EXAMPLE', 'xoxb-1234567890-abcdef123456', 'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe',
      'eyJ1c2VySWQiOjEyM30', 'dXNlcl8xMjM0NTY.abcdef0123456789xyz', 'pa55word', 'redispass', 'hunter2',
    ]) expect(masked).not.toContain(sec)

    const escaped = maskSecrets(JSON.stringify({ out: 'curl -H "Authorization: Bearer abcdefghijk" https://x.com/a?token=sec123' }))
    expect(() => { JSON.parse(escaped) }).not.toThrow(); expect(escaped).not.toContain('abcdefghijk')
    expect([
      sanitizeUrlForLog('postgres://alice:secret@db.corp:5432/app?token=t1&model=m1'),
      sanitizeUrlForLog('https://api.example.com/v1/models?limit=10'),
      sanitizeUrlForLog('not a url with sk-1234567890abcdef'),
    ]).toEqual([
      'postgres://[REDACTED]@db.corp:5432/app?token=[REDACTED]&model=m1',
      'https://api.example.com/v1/models?limit=10', 'not a url with [REDACTED]',
    ])
    const safe = 'code=500 | code: ENOENT | "code": "TRANSPORT" | errCode=ECONNRESET | osCode=ETIMEDOUT | httpStatus=502 | sessionId=550e8400-e29b-41d4-a716-446655440000 | turnId=turn_01 | requestId=req_9876 | traceId=4bf92f35 | sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 | max_tokens=4096 | tokenCount=50 | label="ok"'
    expect([maskSecrets(safe), maskSecrets('')]).toEqual([safe, ''])
  })

  it('truncates surrogate-safely and redacts structured values, error chains, and local timestamps', () => {
    expect([truncateCodePoints('abc', 0), truncateCodePoints('hello', 10), truncateCodePoints('😀😁😂😃😄', 5)]).toEqual(['...[truncated]', 'hello', '😀😁😂😃😄'])
    const cut = truncateCodePoints('😀😁😂😃😄', 3)
    expect(cut).toBe('😀😁😂...[truncated]')
    expect(Array.from(cut).every(ch => (ch.codePointAt(0) ?? 0) < 0xd800 || (ch.codePointAt(0) ?? 0) > 0xdfff)).toBe(true)

    const circular: Record<string, unknown> = { ok: true, apiKey: 'sk-hide', token: 'tok-hide', secret: true, absent: undefined }
    circular.self = circular
    let deep: Record<string, unknown> = { leaf: 'v' }; for (let i = 0; i < 10; i += 1) deep = { child: deep }
    const inner = Object.assign(new Error('ETIMEDOUT sk-1234567890abcdef'), { code: 'ETIMEDOUT', syscall: 'connect', hostname: 'h', address: '10.0.0.1', port: 443 })
    const red = redactStructuredValue({ num: 42, bool: false, nil: null, big: 123n, sym: Symbol('tag'), arr: ['Bearer secret12345678', 1], err: new Error('failed', { cause: inner }), circular, deep }) as Record<string, unknown>
    expect(red).toMatchObject({ num: 42, bool: false, nil: null, big: '123', sym: 'Symbol(tag)', arr: ['Bearer [REDACTED]', 1] })
    expect(red.circular).toMatchObject({ ok: true, apiKey: '[REDACTED]', token: '[REDACTED]', secret: true, self: '[Circular]' })
    expect(JSON.stringify(red.deep)).toContain('[MaxDepth]')
    expect((red.err as { cause: string }).cause).toContain('code=ETIMEDOUT, syscall=connect, hostname=h, address=10.0.0.1, port=443')

    const [cycA, cycB] = [new Error('A'), new Error('B')]
    Object.defineProperty(cycB, 'cause', { value: cycA }); Object.defineProperty(cycA, 'cause', { value: cycB })
    expect(serializeError(cycA).cause).toContain('[Circular cause]')
    expect(serializeError(new AggregateError([new Error('s1'), 'str'], 'agg')).cause).toContain('s1')
    expect(serializeError(new Error('outer', { cause: new AggregateError([new Error('leaf')], 'n') })).cause).toContain('leaf')
    let chain = new Error('d0'); for (let i = 1; i <= 10; i += 1) chain = new Error(`d${String(i)}`, { cause: chain })
    expect(serializeError(chain).cause).toContain('d9')
    const noStack = new Error('ns', { cause: 'str' }); delete (noStack as { stack?: string }).stack
    expect(serializeError(noStack).stack).toBeUndefined()
    expect(serializeError(Object.assign(new Error('open'), { code: 'EACCES', syscall: 'open' }))).toMatchObject({ code: 'EACCES', osCode: 'EACCES' })
    expect(serializeError({ name: 'C', message: 'api_key=a', code: 503, osCode: 'E', syscall: 's', cause: 404, stack: 'Bearer secret12345678' }))
      .toMatchObject({ name: 'C', message: 'api_key=[REDACTED]', code: '503', stack: 'Bearer [REDACTED]' })
    expect(serializeError({ detail: 'no-msg' })).toEqual({ message: "{ detail: 'no-msg' }" })
    expect(serializeError('Bearer rawstring12345')).toEqual({ message: 'Bearer [REDACTED]' })
    const sample = new Date(2026, 3, 21, 9, 5, 7, 42)
    sample.getTimezoneOffset = () => -480; expect(formatLocalIso(sample)).toBe('2026-04-21T09:05:07.042+08:00')
    sample.getTimezoneOffset = () => 300; expect(formatLocalIso(sample)).toBe('2026-04-21T09:05:07.042-05:00')
    expect(formatLocalIso()).toMatch(/^\d{4}-\d{2}-\d{2}T/u); expect(localDateStamp()).toMatch(/^\d{4}-\d{2}-\d{2}$/u)
  })
})
