import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { strFromU8, unzipSync, ZipDeflate } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pruneStaleDiagnosticBundles } from '../src/bundle.ts'
import DiagnosticsService, {
  DIAGNOSTICS_BUNDLE_PATH, DIAGNOSTICS_SCHEMA_VERSION, installEarlyHostDiagnostics, localDateStamp,
  MAX_BUNDLE_BYTES, REDACTION_VERSION, type DiagnosticsManifest,
} from '../src/index.ts'

const tempDirs: string[] = []
const mkTmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'dsh-diag-b-')); tempDirs.push(d); return d }
const unzip = (p: string): Record<string, string> =>
  Object.fromEntries(Object.entries(unzipSync(readFileSync(p))).map(([k, v]) => [k, strFromU8(v)]))
afterEach(() => { for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true }); vi.restoreAllMocks() })

describe('DiagnosticsService and single-tier 10 MiB schema v2 bundle export', () => {
  it('reconfigures adopted early logger from cordis.yml Config and logs Host stderr at info with rate limit', async () => {
    const root = mkTmp()
    const [logsDir, tmpDir] = [join(root, 'logs', 'host'), join(root, 'tmp', 'diagnostics')]
    mkdirSync(logsDir, { recursive: true }); writeFileSync(join(logsDir, 'host-2020-01-01.jsonl'), '{"msg":"ancient"}\n')
    const ctx = new Context()
    const disposeEarly = installEarlyHostDiagnostics(ctx, { logsDir, maxFileBytes: 1 << 20, maxTotalBytes: 2 << 20, retentionDays: 7, maxEntryChars: 4096, loggerLevel: 'warn', captureStderr: true })
    ctx.logger('pre').info('pre-adopt-log')
    for (let i = 0; i < 102; i += 1) process.stderr.write(`early-stderr-${String(i)}\n`)
    const fiber = await ctx.plugin(DiagnosticsService, { logsDir, tmpDir, loggerLevel: 'debug', maxFileBytes: 64 << 10, maxTotalBytes: 256 << 10, retentionDays: 1, maxEntryChars: 300, captureStderr: false })
    expect(existsSync(join(logsDir, 'host-2020-01-01.jsonl'))).toBe(false)
    ctx.logger('reconf').debug('debug-now-active'); ctx.diagnostics.log({ level: 'info', module: 'reconf', msg: 'A'.repeat(400) })
    process.stderr.write('stderr-disabled-after-reconfigure\n')
    const bundle = await ctx.diagnostics.collectBundle({ includeCrashes: true })
    const hostLines = unzip(bundle.zipPath)['logs/host.jsonl']!.trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
    const stderrEntries = hostLines.filter(e => e.module === 'stderr')
    expect(stderrEntries.length > 0 && stderrEntries.every(e => e.level === 'info')).toBe(true)
    expect(stderrEntries.some(e => e.msg === 'omitted 2 stderr lines')).toBe(true)
    expect(stderrEntries.some(e => String(e.msg).includes('stderr-disabled-after-reconfigure'))).toBe(false)
    expect(hostLines.some(e => e.level === 'debug' && String(e.msg).includes('debug-now-active'))).toBe(true)
    expect(hostLines.some(e => e.module === 'reconf' && String(e.msg).endsWith('...[truncated]'))).toBe(true)
    await bundle.dispose(); await fiber.dispose()
    const ctx2 = new Context()
    const d2 = installEarlyHostDiagnostics(ctx2, { logsDir, captureStderr: false })
    await (await ctx2.plugin(DiagnosticsService, { logsDir, tmpDir, captureStderr: false })).dispose()
    await (await ctx2.plugin(DiagnosticsService, { logsDir, tmpDir, captureStderr: true })).dispose()
    d2(); await (await ctx2.plugin(DiagnosticsService, { logsDir, tmpDir, captureStderr: false })).dispose()
    disposeEarly(); disposeEarly()
  })

  it('trims oldest lines across all levels with omittedTimeRange, single-pass zip, and single-flight', async () => {
    const root = mkTmp()
    const [logsDir, tmpDir] = [join(root, 'logs', 'host'), join(root, 'tmp', 'diagnostics')]
    mkdirSync(logsDir, { recursive: true })
    const [todayLog, baseMs] = [join(logsDir, `host-${localDateStamp(new Date())}.jsonl`), Date.now() - 200_000]
    writeFileSync(todayLog, `${Array.from({ length: 180 }, (_, i) => JSON.stringify({ ts: new Date(baseMs + i * 1000).toISOString(), level: i % 2 === 0 ? 'error' : 'warn', process: 'host', module: 'llm', event: 'llm.request.failed', msg: `ERROR_SEQ_${String(i).padStart(3, '0')}_${'payload-'.repeat(25)}` })).join('\n')}\n`)
    const ctx = new Context()
    const fiber = await ctx.plugin(DiagnosticsService, { logsDir, tmpDir, captureStderr: false })
    const pushSpy = vi.spyOn(ZipDeflate.prototype, 'push')
    const [b1, b2] = await Promise.all([
      ctx.diagnostics.collectBundle({ maxCompressedBytes: 10240, includeCrashes: false }),
      ctx.diagnostics.collectBundle({ maxCompressedBytes: 10240, includeCrashes: false }),
    ])
    expect(pushSpy).toHaveBeenCalledTimes(5); pushSpy.mockRestore()
    expect(b1.zipPath).toBe(b2.zipPath); expect(b1.sizeBytes).toBeLessThanOrEqual(10240)
    expect(b1.manifest).toMatchObject({ truncated: true, omittedTimeRange: { from: new Date(baseMs).toISOString() } })
    expect(b1.manifest.omittedLines).toBeGreaterThan(0)
    const hostText = unzip(b1.zipPath)['logs/host.jsonl']!
    expect(hostText).toContain('ERROR_SEQ_179_'); expect(hostText).not.toContain('ERROR_SEQ_000_')
    await b1.dispose(); await b1.dispose(); expect(existsSync(b1.zipPath)).toBe(true)
    await b2.dispose(); expect(existsSync(b1.zipPath)).toBe(false)
    writeFileSync(todayLog, `${Array.from({ length: 40 }, (_, i) => JSON.stringify({ ts: new Date(baseMs + i * 1000).toISOString(), level: 'error', process: 'host', module: 'e', msg: randomBytes(400).toString('base64') })).join('\n')}\n`)
    const tight = await ctx.diagnostics.collectBundle({ maxCompressedBytes: 8192, includeCrashes: false })
    expect(tight.sizeBytes).toBeLessThanOrEqual(8192); expect(tight.manifest.truncated).toBe(true)
    await tight.dispose(); await fiber.dispose()
  })

  it('redacts session/subagent JSONL structurally without breaking JSON escapes and enforces HTTP validation + caps', async () => {
    const root = mkTmp()
    const prevEnv: ReadonlyArray<readonly [string, string | undefined]> = [['DSH_HOME', process.env.DSH_HOME], ['HTTP_PROXY', process.env.HTTP_PROXY], ['HTTPS_PROXY', process.env.HTTPS_PROXY], ['NODE_EXTRA_CA_CERTS', process.env.NODE_EXTRA_CA_CERTS]]
    Object.assign(process.env, { DSH_HOME: root, HTTP_PROXY: 'http://u:p@proxy.local:8080', HTTPS_PROXY: 'http://proxy.local:8443', NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem' })
    try {
      const [desktopDir, customDir, extraLogDir] = [join(root, 'desktop'), join(root, 'custom'), join(root, 'extra-logs')]
      for (const dir of [desktopDir, customDir, extraLogDir, join(root, 'logs')]) mkdirSync(dir, { recursive: true })
      writeFileSync(join(desktopDir, 'runtime-env.json'), JSON.stringify({ app: { name: 'TP Cowork', version: '1.2.3', dshVersion: '0.2.1' }, runtime: { electron: '43.0.0', chrome: '136.0.0', locale: 'zh-CN' } }))
      const sameTime = new Date(Date.now() - 10_000)
      writeFileSync(join(desktopDir, 'crash-1.log'), `${'a'.repeat(530 * 1024)}TAIL_MARKER`)
      writeFileSync(join(desktopDir, 'crash-2.log'), 'api_key=a '.repeat(40_000)); writeFileSync(join(desktopDir, 'crash-3.log'), 'small crash')
      utimesSync(join(desktopDir, 'crash-1.log'), sameTime, sameTime); utimesSync(join(desktopDir, 'crash-2.log'), sameTime, sameTime)
      mkdirSync(join(desktopDir, 'crash-dir.log'))
      const oldCrash = join(desktopDir, 'crash-old.log')
      writeFileSync(oldCrash, 'old'); utimesSync(oldCrash, new Date(Date.now() - 20 * 86_400_000), new Date(Date.now() - 20 * 86_400_000))
      writeFileSync(join(root, 'startup-1.log'), 'sk-1234567890abcdef')
      const staleMain = join(desktopDir, 'main-2026-04-01.jsonl')
      writeFileSync(staleMain, `${JSON.stringify({ ts: new Date().toISOString(), level: 'error', process: 'main', module: 'stale', msg: 'STALE_MTIME' })}\n`)
      utimesSync(staleMain, new Date(Date.now() - 48 * 3_600_000), new Date(Date.now() - 48 * 3_600_000))

      const now = Date.now()
      const [t0, t1, today] = [new Date(now - 3000).toISOString(), new Date(now - 1000).toISOString(), localDateStamp(new Date())]
      writeFileSync(join(desktopDir, `main-${today}.jsonl.1`), `${JSON.stringify({ level: 'unknown', process: 'invalid', module: '', msg: 'fb', ts: 'bad-ts' })}\n${JSON.stringify({ level: 'debug', msg: 'missing-ts' })}\n`)
      writeFileSync(join(desktopDir, `main-${today}.jsonl`), `${[
        { ts: t0, level: 'error', process: 'main', module: 'net', event: 'e.rare', msg: 'rare error' },
        { ts: t0, level: 'warn', process: 'main', module: 'net', event: 'w.freq', msg: 'frequent warn', sessionId: 's1', requestId: 'r1' },
        { ts: t1, level: 'warn', process: 'main', module: 'net', event: 'w.freq', msg: 'frequent warn', sessionId: 's2', requestId: 'r2' },
        { ts: t1, level: 'warn', process: 'main', module: 'net', event: 'w.freq', msg: 'frequent warn' },
        { ts: t1, level: 'warn', process: 'main', module: 'net', event: 'tie', msg: 'tie warn' },
        { ts: t1, level: 'error', process: 'main', module: 'net', event: 'tie', msg: 'tie err' },
        { ts: t1, level: 'error', process: 'main', module: 'net', event: 'tie2', msg: 'tie err 2' },
      ].map(l => JSON.stringify(l)).join('\n')}\n`)
      writeFileSync(join(desktopDir, `renderer-${today}.jsonl`), 'raw renderer line\n')
      const extraJsonl = join(extraLogDir, 'extra.jsonl')
      writeFileSync(extraJsonl, `${JSON.stringify({ ts: t1, level: 'warn', process: 'host', module: 'ext', msg: 'ext log' })}\n`)
      writeFileSync(join(extraLogDir, 'extra2.jsonl'), `${JSON.stringify({ ts: t1, level: 'warn', process: 'host', module: 'ext', msg: 'ext 2' })}\n`)
      writeFileSync(join(customDir, 'big.txt'), 'x'.repeat(1_060_000)); writeFileSync(join(customDir, 'small2.txt'), 'ok')
      const smallExtra = join(root, 'small.txt'); writeFileSync(smallExtra, 'access_token=tok123')

      const badEnvDir = join(root, 'bad-env'); mkdirSync(badEnvDir, { recursive: true }); writeFileSync(join(badEnvDir, 'runtime-env.json'), '{bad')
      const sCtx = new Context()
      const sFiber = await sCtx.plugin(DiagnosticsService, { desktopLogsDir: badEnvDir, captureStderr: true })
      sCtx.logger('s').warn('w'); process.stderr.write('standalone-stderr\n')
      await (await sCtx.diagnostics.collectBundle({ includeCrashes: false })).dispose(); await sFiber.dispose()

      const ctx = new Context()
      ctx.provide('agentDefaultModel'); ctx.set('agentDefaultModel', { currentSelection: () => ({ provider: 'newapi', model: 'deepseek-chat' }) })
      ctx.provide('loader'); ctx.set('loader', { entries: () => [{ options: { id: 'ok', name: '@d/ok' }, disabled: false, fiber: { state: 2 } }, { options: { id: 'bad', name: '@d/bad' }, disabled: false, fiber: { state: 0 } }, { options: { id: 'off', name: '@d/off' }, disabled: true, fiber: undefined }, { options: { id: 'throw', name: '@d/throw' }, get disabled(): boolean { throw new Error('x') }, fiber: undefined }] })
      let route: { path: string; methods: readonly string[]; fetch: (req: Request) => Promise<Response> } | undefined
      ctx.provide('connection'); ctx.set('connection', { fetch: { register: (r: NonNullable<typeof route>) => { route = r; return async () => { route = undefined } } } })
      const disposeEarly = installEarlyHostDiagnostics(ctx, { captureStderr: false })
      const fiber = await ctx.plugin(DiagnosticsService, { logsDir: join(root, 'alt-logs'), desktopLogsDir: desktopDir, captureStderr: true })
      const diag = ctx.diagnostics
      expect(diag.maskSecrets('OPENAI_API_KEY=abc code=500')).toBe('OPENAI_API_KEY=[REDACTED] code=500')
      expect(() => diag.registerEnvironmentContributor(' ', () => ({}))).toThrow()
      expect(() => diag.registerLogSource(' ', { dir: customDir, archiveDir: 'x' })).toThrow()
      expect(() => diag.registerLogSource('empty', { archiveDir: 'x' })).toThrow()

      ctx.emit('mcp/connection-status', { serverName: 'zeta', state: 'error', generation: 1, toolCount: 0, observedAt: now })
      ctx.emit('mcp/connection-status', { serverName: 'alpha', state: 'connecting', generation: 1, toolCount: 0, observedAt: now })
      diag.log({ level: 'info', module: 'mcp', event: 'mcp.connect.completed', msg: 'up', data: { serverName: 'alpha', transport: 'stdio' } })
      ctx.emit('mcp/connection-status', { serverName: 'alpha', state: 'connected', generation: 1, toolCount: 2, observedAt: now })
      diag.log({ level: 'error', module: 'mcp', event: 'mcp.err', msg: 'Bearer sec99999999', data: { serverName: 'zeta', transport: 'streamable-http' } })
      diag.log({ level: 'info', module: 'mcp', event: 'mcp.other', msg: 'info', data: { serverName: 'zeta' } })
      diag.log({ level: 'info', module: 'mcp', event: 'mcp.other', msg: 'unseen', data: { serverName: 'gamma' } })

      const disposers = [
        diag.registerEnvironmentContributor('tpcowork', () => ({ tpcowork: { hub: { env: 'prod' }, n: { a: 1 } }, model: { fallbackActive: true } })),
        diag.registerEnvironmentContributor('tpcowork', () => ({ tpcowork: { hub: { env: 'prod' }, n: { b: 2 } }, model: { fallbackActive: true } })),
        diag.registerEnvironmentContributor('custom', async () => ({ flag: true })), diag.registerEnvironmentContributor('empty', () => ({})),
        diag.registerEnvironmentContributor('arr', (() => []) as never), diag.registerEnvironmentContributor('err', () => { throw new Error('boom sk-1234567890abcdef') }),
        diag.registerEnvironmentContributor('str', () => { throw 'boom' }),
        diag.registerLogSource('lf', { file: extraJsonl, archiveDir: 'logs', process: 'host' }), diag.registerLogSource('ldir', { file: extraLogDir, archiveDir: 'logs', process: 'host' }),
        diag.registerLogSource('lm', { file: join(root, 'missing.jsonl'), archiveDir: 'logs', process: 'host' }), diag.registerLogSource('ld', { dir: extraLogDir, archiveDir: 'logs', process: 'host' }),
        diag.registerLogSource('eroot', { file: smallExtra, archiveDir: '/' }), diag.registerLogSource('er', { file: smallExtra, archiveDir: 'old' }),
        diag.registerLogSource('ed', { dir: customDir, archiveDir: 'custom' }), diag.registerLogSource('em', { file: join(root, 'missing.txt'), archiveDir: 'custom' }),
        diag.registerLogSource('er', { file: smallExtra, archiveDir: 'dup' }),
      ]
      disposers[0]!(); disposers[12]!()

      expect(route?.path).toBe(DIAGNOSTICS_BUNDLE_PATH)
      const post = (body: string): Promise<Response> => route!.fetch(new Request('http://localhost/api/diagnostics.bundle', { method: 'POST', body }))
      for (const body of ['{bad', '[]', '{"windowHours":-1}', '{"maxCompressedBytes":100}', JSON.stringify({ maxCompressedBytes: MAX_BUNDLE_BYTES + 1 }), '{"profile":"compact"}', '{"sessionId":1}', '{"includeSession":"y"}', '{"includeCrashes":"n"}']) {
        const res = await post(body)
        expect([res.status, res.headers.get('cache-control')]).toEqual([400, 'no-store'])
      }
      const okRes = await post(JSON.stringify({ windowHours: 24, maxCompressedBytes: MAX_BUNDLE_BYTES, sessionId: 'no-pers', includeSession: true, includeCrashes: true }))
      expect(okRes.status).toBe(200)
      const zipBuf = Buffer.from(await okRes.arrayBuffer())
      expect(createHash('sha256').update(zipBuf).digest('hex')).toBe(okRes.headers.get('x-diagnostics-sha256'))
      const extracted = unzipSync(zipBuf)
      const manifest = JSON.parse(strFromU8(extracted['manifest.json']!)) as DiagnosticsManifest
      expect(manifest).toMatchObject({
        schemaVersion: DIAGNOSTICS_SCHEMA_VERSION, redactionVersion: REDACTION_VERSION, maxBytes: MAX_BUNDLE_BYTES,
      })
      expect(manifest.environment).toMatchObject({ appVersion: '1.2.3', dshVersion: '0.2.1', hubEnv: 'prod', model: 'deepseek-chat', fallbackActive: true, proxyConfigured: true })
      expect(manifest.topErrors[0]).toMatchObject({ msg: 'frequent warn', count: 3 })
      expect(strFromU8(extracted['logs/main.jsonl']!)).not.toContain('STALE_MTIME')
      expect(extracted['logs/mcp.jsonl']).toBeUndefined()
      expect(strFromU8(extracted['crashes/crash-1.log']!)).toContain('TAIL_MARKER')
      expect(strFromU8(extracted['dup/small.txt']!)).toContain('access_token=[REDACTED]')
      expect((await post('')).status).toBe(200)
      const run = async (o: Parameters<typeof diag.collectBundle>[0]): Promise<void> => { await (await diag.collectBundle(o)).dispose() }
      await run({ includeSession: true, includeCrashes: false }); await run({ includeSession: true, sessionId: 'no-pers', includeCrashes: false })

      const [rootId, childId] = [brandString<SessionId>('root-s1'), brandString<SessionId>('child-s2')]
      let flushed = 0
      ctx.provide('sessions'); ctx.set('sessions', { get: (id: SessionId) => (id === rootId ? { id } : undefined), flush: async () => { flushed += 1 } })
      ctx.provide('sessionPersistence'); ctx.set('sessionPersistence', {
        open: async (id: SessionId) => {
          const sid = String(id)
          if (sid === 'not-found' || sid === 'c-miss') { const e = new Error('gone'); e.name = 'SessionPersistenceNotFoundError'; throw e }
          if (sid === 'boom' || sid === 'c-err') throw new Error('disk fail')
          if (sid === 'boom-s' || sid === 'c-str') throw 'str-fail'
          if (sid === 'hdr-only') return { header: { version: 4, id, createdAt: '2026-04-21T00:00:00.000Z', cwd: 'x'.repeat(2000), isSeeded: false }, read: async () => ({ events: [] }), close: async () => {} }
          if (sid === 'big') return { header: { version: 4, id, createdAt: '2026-04-21T00:00:00.000Z', isSeeded: false, parentSession: brandString<SessionId>('p0'), origin: 'user', agentPreset: 'default' }, read: async () => ({ events: Array.from({ length: 80 }, (_, i) => ({ seq: i + 1, type: 'user/message', time: i, data: { text: `ev-${String(i)}-${'z'.repeat(160)}` } })) }), close: async () => {} }
          return {
            header: { version: 4, id, createdAt: '2026-04-21T00:00:00.000Z', cwd: '/tmp/ws', isSeeded: false },
            read: async () => ({
              events: id === rootId
                ? [{ seq: 1, type: 'tool/result', time: 1, data: { out: 'curl -H "Authorization: Bearer abcdefghijk" "https://x.com/a?token=urltok123"', nested: '{"apiKey":"plain-secret","password":"hunter2"}', env: 'OPENAI_API_KEY=envsec\nGITHUB_TOKEN=ghp_1234567890abcdefghij123456\npostgres://dbu:dbp@db/x\neyJ1c2VySWQiOjEyM30.a1b2c3d4e5f6g7h8i9j0', creds: { apiKey: 'obj-key', OPENAI_API_KEY: 'obj-env' } } }, { seq: 2, type: 'assistant/message', time: 2, data: { text: 'ok code=200' } }]
                : [{ seq: 1, type: 'user/message', time: 1, data: { text: 'Bearer childsecret123456' } }],
            }),
            close: async () => {},
          }
        },
      })
      await run({ includeSession: true, sessionId: 'hdr-only', includeCrashes: false })
      ctx.provide('sessionQuery'); ctx.set('sessionQuery', {
        traceSession: async (id: SessionId) => {
          if (String(id) === 'lin-s') throw 'lin-fail'
          if (String(id) === 'lin-e') throw new Error('lin-err')
          const desc = String(id) === 'root-s1' ? [{ session: { header: { id: childId } }, descendants: [] }] : ['c-miss', 'c-err', 'c-str', '', String(id)].map(x => ({ session: { header: { id: brandString<SessionId>(x) } }, descendants: [] }))
          return { session: { header: { id } }, descendants: desc }
        },
      })

      const sessBundle = await diag.collectBundle({ includeSession: true, sessionId: 'root-s1', includeCrashes: false, maxCompressedBytes: 50 << 20 })
      expect([flushed, sessBundle.manifest.maxBytes]).toEqual([1, MAX_BUNDLE_BYTES])
      const sessFiles = unzip(sessBundle.zipPath)
      const parsedSess = sessFiles['session/session.v4.jsonl']!.trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
      expect(parsedSess).toHaveLength(3)
      expect((parsedSess[1] as { data: Record<string, unknown> }).data).toMatchObject({ out: 'curl -H "Authorization: Bearer [REDACTED]" "https://x.com/a?token=[REDACTED]"', nested: '{"apiKey":"[REDACTED]","password":"[REDACTED]"}', creds: { apiKey: '[REDACTED]', OPENAI_API_KEY: '[REDACTED]' } })
      for (const bad of ['abcdefghijk', 'urltok123', 'plain-secret', 'hunter2', 'envsec', 'ghp_1234567890abcdefghij123456', 'dbu:dbp', 'eyJ1c2VySWQiOjEyM30', 'obj-key', 'obj-env']) expect(sessFiles['session/session.v4.jsonl']).not.toContain(bad)
      expect(sessFiles['session/subagents/child-s2/session.v4.jsonl']).toContain('Bearer [REDACTED]')
      await sessBundle.dispose()

      for (const sid of ['not-found', 'boom', 'boom-s', 'lin-s', 'lin-e']) await run({ includeSession: true, sessionId: sid, includeCrashes: false })
      const trimSess = await diag.collectBundle({ includeSession: true, sessionId: 'big', includeCrashes: true, maxCompressedBytes: 8_000 })
      expect(trimSess.manifest.omitted.some(o => o.includes('trimmed older events'))).toBe(true); await trimSess.dispose()
      await run({ includeSession: true, sessionId: 'hdr-only', includeCrashes: false, maxCompressedBytes: 4_096 })
      const tiny = await diag.collectBundle({ includeSession: true, sessionId: 'big', includeCrashes: true, maxCompressedBytes: 4_096 })
      expect(tiny.manifest.omitted.some(o => o.includes('omitted to fit'))).toBe(true); await tiny.dispose()

      const tmpDir = join(root, 'tmp', 'diagnostics')
      const [staleZip, freshZip] = [join(tmpDir, 'diag-00000000-0000-4000-8000-000000000001.zip'), join(tmpDir, 'diag-00000000-0000-4000-8000-000000000002.zip')]
      writeFileSync(staleZip, 's'); writeFileSync(freshZip, 'f')
      utimesSync(staleZip, new Date(Date.now() - 7_200_000), new Date(Date.now() - 7_200_000))
      await pruneStaleDiagnosticBundles(tmpDir, 3_600_000)
      expect([existsSync(staleZip), existsSync(freshZip)]).toEqual([false, true])

      const orig = diag.collectBundle.bind(diag)
      diag.collectBundle = async () => { throw new Error('forced') }
      expect((await post('{}')).status).toBe(500)
      diag.collectBundle = orig; for (const fn of disposers) fn(); await fiber.dispose(); disposeEarly()
    } finally {
      for (const [k, v] of prevEnv) { if (v === undefined) Reflect.deleteProperty(process.env, k); else process.env[k] = v }
    }
  })
})
