import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import DiagnosticsService, {
  DIAGNOSTICS_BUNDLE_PATH,
  DIAGNOSTICS_SCHEMA_VERSION,
  installEarlyHostDiagnostics,
  pruneStaleDiagnosticBundles,
  REDACTION_VERSION,
  type DiagnosticsManifest,
} from '../src/index.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-diag-bundle-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function unzipArchive(zipPath: string): Record<string, string> {
  const raw = unzipSync(readFileSync(zipPath))
  const out: Record<string, string> = {}
  for (const [name, bytes] of Object.entries(raw)) {
    out[name] = strFromU8(bytes)
  }
  return out
}

describe('DiagnosticsService and schema v2 bundle export', () => {
  it('adopts early host diagnostics, tracks MCP status, merges environment contributors, and collects crashes/pnpm/custom logs', async () => {
    const root = makeTempDir()
    const logsDir = join(root, 'logs', 'host')
    const tmpDir = join(root, 'tmp', 'diagnostics')
    const desktopLogsDir = join(root, 'desktop-logs')
    const profileDir = join(root, 'profile')
    const customDir = join(root, 'custom-logs')
    mkdirSync(desktopLogsDir, { recursive: true })
    mkdirSync(join(profileDir, '.plugin-manager', 'logs', 'op-install-1'), { recursive: true })
    mkdirSync(customDir, { recursive: true })
    mkdirSync(join(root, 'logs'), { recursive: true })

    writeFileSync(join(desktopLogsDir, 'runtime-env.json'), JSON.stringify({
      app: { name: 'TP Cowork', version: '1.2.3', dshVersion: '0.2.1' },
      runtime: { electron: '43.0.0', chrome: '136.0.0', locale: 'zh-CN' },
    }))
    writeFileSync(join(desktopLogsDir, 'crash-2026-04-21.log'), 'Crash stack Authorization: Bearer crashsecret123456\n')
    writeFileSync(join(root, 'logs', 'startup-2026-04-21.log'), 'Startup failure sk-1234567890abcdef\n')
    writeFileSync(join(profileDir, '.plugin-manager', 'logs', 'op-install-1', 'pnpm.log'), 'ERR_PNPM_FETCH_401 api_key=mysecret\n')
    writeFileSync(join(desktopLogsDir, 'main-2026-04-21.jsonl'), `${JSON.stringify({
      ts: new Date().toISOString(),
      level: 'error',
      process: 'main',
      module: 'desktop-main',
      event: 'main.uncaught',
      msg: 'Main error with sk-1234567890abcdef',
    })}\n`)
    writeFileSync(join(desktopLogsDir, 'renderer-2026-04-21.jsonl'), 'unstructured renderer line\n')
    writeFileSync(join(customDir, 'extra.log'), 'custom note access_token=secret123\n')

    const ctx = new Context()
    ctx.provide('profileContext')
    ctx.set('profileContext', { dir: profileDir })
    ctx.provide('agentDefaultModel')
    ctx.set('agentDefaultModel', { currentSelection: () => ({ provider: 'newapi', model: 'deepseek-chat' }) })
    ctx.provide('loader')
    ctx.set('loader', {
      entries: () => [
        { options: { id: 'ok-plugin', name: '@deepseek-ai/ok' }, disabled: false, fiber: { state: 2 } },
        { options: { id: 'bad-plugin', name: '@deepseek-ai/bad' }, disabled: false, fiber: { state: 0 } },
        { options: { id: 'disabled-plugin', name: '@deepseek-ai/off' }, disabled: true, fiber: undefined },
      ],
    })

    const disposeEarly = installEarlyHostDiagnostics(ctx, { logsDir, captureStderr: false })
    ctx.logger('boot').warn('early warning before DiagnosticsService mounted')
    const fiber = await ctx.plugin(DiagnosticsService, {
      logsDir,
      tmpDir,
      desktopLogsDir,
      captureStderr: false,
    })

    const diag = ctx.diagnostics
    expect(diag.maskSecrets('api_key=abc123 code=500')).toBe('api_key=[REDACTED] code=500')

    ctx.emit('mcp/connection-status', {
      serverName: 'weather',
      state: 'connected',
      generation: 1,
      toolCount: 3,
      observedAt: Date.now(),
    })
    diag.log({
      level: 'error',
      process: 'mcp',
      module: 'mcp',
      event: 'mcp.tools.call.failed',
      msg: 'MCP call failed with Bearer secret99999999',
      sessionId: 'sess-123',
      requestId: 'req-456',
      data: { serverName: 'weather', transport: 'streamable-http' },
    })
    diag.log({
      level: 'info',
      module: 'llm',
      event: 'llm.request.completed',
      msg: 'LLM finished',
      durationMs: 215,
    })

    const disposeContrib1 = diag.registerEnvironmentContributor('tpcowork', () => ({
      tpcowork: { skillhubBaseURL: 'https://skillhub.corp.local', apiKey: 'must-redact' },
    }))
    const disposeContrib2 = diag.registerEnvironmentContributor('custom-section', async () => ({
      featureFlag: true,
    }))
    const disposeContribBad = diag.registerEnvironmentContributor('broken', () => {
      throw new Error('contributor boom sk-1234567890abcdef')
    })
    const disposeExtraSource = diag.registerLogSource('custom', {
      dir: customDir,
      archiveDir: 'extra-logs',
    })
    expect(() => diag.registerEnvironmentContributor(' ', () => ({}))).toThrow()
    expect(() => diag.registerLogSource(' ', { dir: customDir, archiveDir: 'x' })).toThrow()
    expect(() => diag.registerLogSource('empty', { archiveDir: 'x' })).toThrow()

    const bundle = await diag.collectBundle({ windowHours: 24, includeCrashes: true })
    expect(existsSync(bundle.zipPath)).toBe(true)
    const digest = createHash('sha256').update(readFileSync(bundle.zipPath)).digest('hex')
    expect(bundle.sha256).toBe(digest)

    const files = unzipArchive(bundle.zipPath)
    const manifest = JSON.parse(files['manifest.json']!) as DiagnosticsManifest
    expect(manifest.schemaVersion).toBe(DIAGNOSTICS_SCHEMA_VERSION)
    expect(manifest.redactionVersion).toBe(REDACTION_VERSION)
    expect(manifest.profile).toBe('full')
    expect(manifest.counts.error).toBeGreaterThanOrEqual(2)
    expect(manifest.counts.warn).toBeGreaterThanOrEqual(1)
    expect(manifest.counts.crashes).toBe(2)
    expect(manifest.processes).toEqual(expect.arrayContaining(['main', 'host', 'renderer', 'mcp']))
    expect(manifest.topErrors.length).toBeGreaterThan(0)
    expect(manifest.omitted.some(item => item.includes('broken') && !item.includes('sk-1234567890abcdef'))).toBe(true)

    const env = JSON.parse(files['environment.json']!) as Record<string, unknown>
    expect(env.app).toMatchObject({ name: 'TP Cowork', version: '1.2.3' })
    expect(env.tpcowork).toEqual({ skillhubBaseURL: 'https://skillhub.corp.local', apiKey: '[REDACTED]' })
    expect(env['custom-section']).toEqual({ featureFlag: true })
    expect(env.plugins).toEqual({
      loaded: ['ok-plugin (@deepseek-ai/ok)'],
      failed: ['bad-plugin (@deepseek-ai/bad)'],
    })
    expect((env.mcp as { servers: Array<Record<string, unknown>> }).servers[0]).toMatchObject({
      name: 'weather',
      transport: 'http',
      toolCount: 3,
    })

    expect(files['crashes/crash-2026-04-21.log']).toContain('Bearer [REDACTED]')
    expect(files['crashes/startup-2026-04-21.log']).not.toContain('sk-1234567890abcdef')
    expect(files['crashes/pnpm-failed-op-install-1.log']).toContain('api_key=[REDACTED]')
    expect(files['extra-logs/extra.log']).toContain('access_token=[REDACTED]')
    expect(files['logs/host.jsonl']).toContain('early warning before DiagnosticsService mounted')
    expect(files['logs/mcp.jsonl']).toContain('Bearer [REDACTED]')
    expect(files['logs/main.jsonl']).not.toContain('sk-1234567890abcdef')

    await bundle.dispose()
    expect(existsSync(bundle.zipPath)).toBe(false)
    await bundle.dispose()

    disposeContrib1()
    disposeContrib2()
    disposeContribBad()
    disposeExtraSource()
    await fiber.dispose()
    disposeEarly()
  })

  it('enforces P0 > P1 > P2 quotas so INFO floods never evict ERROR/WARN logs and respects compact caps', async () => {
    const root = makeTempDir()
    const logsDir = join(root, 'logs', 'host')
    const tmpDir = join(root, 'tmp', 'diagnostics')

    const ctx = new Context()
    const fiber = await ctx.plugin(DiagnosticsService, { logsDir, tmpDir, captureStderr: false })

    // Emit P0 error & warn records first.
    for (let i = 0; i < 6; i += 1) {
      ctx.diagnostics.log({
        level: i % 2 === 0 ? 'error' : 'warn',
        module: 'llm',
        event: 'llm.request.failed',
        msg: `CRITICAL_P0_RECORD_${String(i)}`,
      })
    }
    // Flood high-entropy INFO lines (P2) that cannot compress to tiny bytes.
    for (let i = 0; i < 200; i += 1) {
      const noise = createHash('sha256').update(`noise-${String(i)}`).digest('hex').repeat(8)
      ctx.diagnostics.log({
        level: 'info',
        module: 'chatty',
        event: 'chatty.info',
        msg: `P2_INFO_${String(i)}_${noise}`,
      })
    }

    const capBytes = 12 * 1024
    const bundle = await ctx.diagnostics.collectBundle({
      profile: 'compact',
      maxCompressedBytes: capBytes,
      includeCrashes: false,
    })

    expect(bundle.sizeBytes).toBeLessThanOrEqual(capBytes)
    const files = unzipArchive(bundle.zipPath)
    const hostLog = files['logs/host.jsonl']!
    // Every single P0 error/warn record MUST survive.
    for (let i = 0; i < 6; i += 1) {
      expect(hostLog).toContain(`CRITICAL_P0_RECORD_${String(i)}`)
    }
    // Some P2 info records must have been omitted to satisfy the cap.
    expect(bundle.manifest.counts.error).toBe(3)
    expect(bundle.manifest.counts.warn).toBe(3)
    expect(bundle.manifest.counts.info).toBeLessThan(200)
    expect(bundle.manifest.omitted.some(item => item.includes('older info/debug lines'))).toBe(true)

    await bundle.dispose()
    await fiber.dispose()
  })

  it('exports full root session and subagent logs redacted while excluding binary media', async () => {
    const root = makeTempDir()
    const logsDir = join(root, 'logs', 'host')
    const tmpDir = join(root, 'tmp', 'diagnostics')

    const rootId = brandString<SessionId>('root-session-1')
    const childId = brandString<SessionId>('child-session-2')
    let flushed = 0

    const makeHandle = (id: SessionId, secret: string) => ({
      header: {
        version: 4,
        id,
        createdAt: '2026-04-21T00:00:00.000Z',
        cwd: '/tmp/workspace',
        isSeeded: false,
      },
      read: async () => ({
        events: [
          { seq: 1, type: 'user/message', time: 1000, data: { text: `prompt with ${secret}` } },
          { seq: 2, type: 'assistant/message', time: 2000, data: { text: 'ok code=200' } },
        ],
      }),
      close: async () => {},
    })

    const ctx = new Context()
    ctx.provide('sessions')
    ctx.set('sessions', {
      get: (id: SessionId) => id === rootId ? { id } : undefined,
      flush: async () => { flushed += 1 },
    })
    ctx.provide('sessionPersistence')
    ctx.set('sessionPersistence', {
      open: async (id: SessionId) => {
        if (id === rootId) return makeHandle(rootId, 'sk-rootsecret123456')
        if (id === childId) return makeHandle(childId, 'Bearer childsecret123456')
        const err = new Error('not found')
        err.name = 'SessionPersistenceNotFoundError'
        throw err
      },
    })
    ctx.provide('sessionQuery')
    ctx.set('sessionQuery', {
      traceSession: async () => ({
        session: { header: { id: rootId } },
        descendants: [
          { session: { header: { id: childId } }, descendants: [] },
        ],
      }),
    })

    const fiber = await ctx.plugin(DiagnosticsService, { logsDir, tmpDir, captureStderr: false })
    const bundle = await ctx.diagnostics.collectBundle({
      includeSession: true,
      sessionId: 'root-session-1',
    })

    expect(flushed).toBe(1)
    expect(bundle.manifest.hasSession).toBe(true)
    expect(bundle.manifest.sessionId).toBe('root-session-1')

    const files = unzipArchive(bundle.zipPath)
    expect(files['session/session.v4.jsonl']).toBeDefined()
    expect(files['session/session.v4.jsonl']).not.toContain('sk-rootsecret123456')
    expect(files['session/session.v4.jsonl']).toContain('code=200')
    expect(files['session/subagents/child-session-2/session.v4.jsonl']).toBeDefined()
    expect(files['session/subagents/child-session-2/session.v4.jsonl']).toContain('Bearer [REDACTED]')
    const meta = JSON.parse(files['session/session-meta.json']!) as Record<string, unknown>
    expect(meta).toMatchObject({ sessionId: 'root-session-1', subagentCount: 1, binaryMediaExcluded: true })
    // Verify no binary attachment files are included.
    expect(Object.keys(files).some(path => path.startsWith('session/attachments/'))).toBe(false)

    await bundle.dispose()
    await fiber.dispose()
  })

  it('serves POST /api/diagnostics.bundle over connection.fetch with validation, no-store header, and temp cleanup', async () => {
    const root = makeTempDir()
    const logsDir = join(root, 'logs', 'host')
    const tmpDir = join(root, 'tmp', 'diagnostics')

    let registeredRoute: {
      path: string
      methods: readonly string[]
      fetch: (request: Request) => Promise<Response>
    } | undefined

    const ctx = new Context()
    ctx.provide('connection')
    ctx.set('connection', {
      fetch: {
        register: (route: NonNullable<typeof registeredRoute>) => {
          registeredRoute = route
          return async () => { registeredRoute = undefined }
        },
      },
    })
    const fiber = await ctx.plugin(DiagnosticsService, { logsDir, tmpDir, captureStderr: false })

    expect(registeredRoute?.path).toBe(DIAGNOSTICS_BUNDLE_PATH)
    expect(registeredRoute?.methods).toEqual(['POST'])

    const badJson = await registeredRoute!.fetch(new Request('http://localhost/api/diagnostics.bundle', {
      method: 'POST',
      body: '{invalid',
    }))
    expect(badJson.status).toBe(400)
    expect(badJson.headers.get('cache-control')).toBe('no-store')

    const badBody = await registeredRoute!.fetch(new Request('http://localhost/api/diagnostics.bundle', {
      method: 'POST',
      body: JSON.stringify({ profile: 'invalid-profile' }),
    }))
    expect(badBody.status).toBe(400)

    const badWindow = await registeredRoute!.fetch(new Request('http://localhost/api/diagnostics.bundle', {
      method: 'POST',
      body: JSON.stringify({ windowHours: -1 }),
    }))
    expect(badWindow.status).toBe(400)

    ctx.diagnostics.log({ level: 'error', module: 'network', msg: 'route test error' })
    const ok = await registeredRoute!.fetch(new Request('http://localhost/api/diagnostics.bundle', {
      method: 'POST',
      body: JSON.stringify({ windowHours: 24, profile: 'full' }),
    }))
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('application/zip')
    expect(ok.headers.get('cache-control')).toBe('no-store')
    expect(ok.headers.get('x-diagnostics-sha256')).toMatch(/^[0-9a-f]{64}$/u)

    const buf = Buffer.from(await ok.arrayBuffer())
    expect(createHash('sha256').update(buf).digest('hex')).toBe(ok.headers.get('x-diagnostics-sha256'))
    const extracted = unzipSync(buf)
    expect(extracted['manifest.json']).toBeDefined()
    expect(extracted['environment.json']).toBeDefined()

    // Test stale temporary bundle cleanup directly (both stale removed and fresh retained).
    const staleZip = join(tmpDir, 'diag-00000000-0000-4000-8000-000000000001.zip')
    const freshZip = join(tmpDir, 'diag-00000000-0000-4000-8000-000000000002.zip')
    writeFileSync(staleZip, 'stale')
    writeFileSync(freshZip, 'fresh')
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000)
    utimesSync(staleZip, oldTime, oldTime)
    await pruneStaleDiagnosticBundles(tmpDir, 60 * 60 * 1000)
    expect(existsSync(staleZip)).toBe(false)
    expect(existsSync(freshZip)).toBe(true)

    await fiber.dispose()
  })

  it('covers early stderr capture, default paths, validation errors, session failure/trimming, log sources, and error aggregation', async () => {
    const root = makeTempDir()
    const prevDshHome = process.env.DSH_HOME
    const prevHttpProxy = process.env.HTTP_PROXY
    const prevHttpsProxy = process.env.HTTPS_PROXY
    const prevCa = process.env.NODE_EXTRA_CA_CERTS
    process.env.DSH_HOME = root
    process.env.HTTP_PROXY = 'http://user:pass@proxy.local:8080'
    process.env.HTTPS_PROXY = 'http://proxy.local:8443'
    process.env.NODE_EXTRA_CA_CERTS = '/etc/ssl/corp.pem'

    try {
      const desktopLogsDir = join(root, 'desktop-logs')
      const profileDir = join(root, 'profile')
      const customDir = join(root, 'custom-dir')
      const logSourceDir = join(root, 'extra-jsonl-dir')
      mkdirSync(desktopLogsDir, { recursive: true })
      mkdirSync(join(profileDir, '.plugin-manager', 'logs', 'op-a'), { recursive: true })
      mkdirSync(join(profileDir, '.plugin-manager', 'logs', 'op-b'), { recursive: true })
      mkdirSync(join(profileDir, '.plugin-manager', 'logs', 'op-empty'), { recursive: true })
      mkdirSync(customDir, { recursive: true })
      mkdirSync(logSourceDir, { recursive: true })
      mkdirSync(join(root, 'logs'), { recursive: true })

      // Non-object runtime-env.json + multiple crash/startup/pnpm logs with matching mtimeMs tie-breakers.
      writeFileSync(join(desktopLogsDir, 'runtime-env.json'), '[]')
      const sameTime = new Date(Date.now() - 10_000)
      writeFileSync(join(desktopLogsDir, 'crash-2026-04-20.log'), 'x'.repeat(600 * 1024))
      writeFileSync(join(desktopLogsDir, 'crash-2026-04-21.log'), 'recent crash')
      utimesSync(join(desktopLogsDir, 'crash-2026-04-20.log'), sameTime, sameTime)
      utimesSync(join(desktopLogsDir, 'crash-2026-04-21.log'), sameTime, sameTime)
      mkdirSync(join(desktopLogsDir, 'crash-dir.log'))
      const ancientCrash = join(desktopLogsDir, 'crash-2026-01-01.log')
      writeFileSync(ancientCrash, 'too old crash')
      const oldDate = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000)
      utimesSync(ancientCrash, oldDate, oldDate)
      writeFileSync(join(root, 'logs', 'startup-2026-04-20.log'), 'startup 1')
      writeFileSync(join(root, 'logs', 'startup-2026-04-21.log'), 'startup 2')
      utimesSync(join(root, 'logs', 'startup-2026-04-20.log'), sameTime, sameTime)
      utimesSync(join(root, 'logs', 'startup-2026-04-21.log'), sameTime, sameTime)
      writeFileSync(join(profileDir, '.plugin-manager', 'logs', 'op-a', 'pnpm.log'), 'pnpm err a')
      writeFileSync(join(profileDir, '.plugin-manager', 'logs', 'op-b', 'pnpm.log'), 'pnpm err b')
      const oldPnpm = join(profileDir, '.plugin-manager', 'logs', 'op-empty', 'pnpm.log')
      writeFileSync(oldPnpm, 'stale pnpm')
      utimesSync(oldPnpm, oldDate, oldDate)

      // Rotated logs + malformed JSONL lines + duplicate errors (older + newer without session/request) + debug lines.
      const nowIso = new Date().toISOString()
      const earlierIso = new Date(Date.now() - 5000).toISOString()
      const laterIso = new Date(Date.now() + 1000).toISOString()
      writeFileSync(join(desktopLogsDir, 'main-2026-04-21.jsonl.2'), `${JSON.stringify({ ts: nowIso, level: 'debug', process: 'main', module: 'boot', msg: 'debug line' })}\n`)
      writeFileSync(join(desktopLogsDir, 'main-2026-04-21.jsonl.1'), [
        JSON.stringify({ level: 'unknown-level', process: 'invalid', module: '', msg: 'fallback line', ts: 'not-a-date' }),
        JSON.stringify({ level: 'info', msg: 'missing ts line' }),
      ].join('\n') + '\n')
      writeFileSync(join(desktopLogsDir, 'main-2026-04-21.jsonl'), [
        JSON.stringify({ ts: nowIso, level: 'error', process: 'main', module: 'net', event: 'net.err', msg: 'same error', sessionId: 's1', requestId: 'r1' }),
        JSON.stringify({ ts: earlierIso, level: 'error', process: 'main', module: 'net', event: 'net.err', msg: 'same error' }),
        JSON.stringify({ ts: laterIso, level: 'error', process: 'main', module: 'net', event: 'net.err', msg: 'same error' }),
        JSON.stringify({ ts: laterIso, level: 'error', process: 'main', module: 'net', event: 'net.err', msg: 'same error', sessionId: 's2', requestId: 'r2' }),
        JSON.stringify({ ts: nowIso, level: 'error', process: 'main', module: 'net', event: 'net.err', msg: 'other error' }),
      ].join('\n') + '\n')

      const extraJsonlFile = join(logSourceDir, 'custom-extra.jsonl')
      writeFileSync(extraJsonlFile, `${JSON.stringify({ ts: nowIso, level: 'warn', process: 'host', module: 'custom', msg: 'from log source' })}\n`)
      writeFileSync(join(logSourceDir, 'custom-extra-2.jsonl'), `${JSON.stringify({ ts: nowIso, level: 'warn', process: 'host', module: 'custom', msg: 'from log source 2' })}\n`)
      writeFileSync(join(customDir, 'f1.txt'), 'a'.repeat(500))
      writeFileSync(join(customDir, 'f2.txt'), 'b'.repeat(500))
      const singleFile = join(root, 'single-extra.log')
      writeFileSync(singleFile, 'single extra text')

      const ctx = new Context()
      ctx.provide('profileContext')
      ctx.set('profileContext', { dir: profileDir })
      ctx.provide('loader')
      ctx.set('loader', {
        entries: () => [
          {
            options: { id: 'throwing-disabled', name: '@deepseek-ai/throw' },
            get disabled(): boolean { throw new Error('bad disabled') },
            fiber: undefined,
          },
        ],
      })
      let registeredRoute: { fetch: (request: Request) => Promise<Response> } | undefined
      ctx.provide('connection')
      ctx.set('connection', {
        fetch: {
          register: (route: { fetch: (request: Request) => Promise<Response> }) => {
            registeredRoute = route
            return async () => { registeredRoute = undefined }
          },
        },
      })

      // Mount a standalone DiagnosticsService with default logsDir + captureStderr: true (no early attachment)
      // to exercise default logsDir resolution, Cordis exporter sink, and process.stderr capture directly.
      const standaloneCtx = new Context()
      standaloneCtx.provide('profileContext')
      standaloneCtx.set('profileContext', { dir: join(root, 'empty-profile') })
      const brokenEnvDir = join(root, 'broken-desktop-env')
      mkdirSync(brokenEnvDir, { recursive: true })
      writeFileSync(join(brokenEnvDir, 'runtime-env.json'), '{not-valid-json')
      const standaloneFiber = await standaloneCtx.plugin(DiagnosticsService, { desktopLogsDir: brokenEnvDir, captureStderr: true })
      standaloneCtx.logger('standalone').warn('standalone warn')
      process.stderr.write('standalone stderr line\n')
      // Exercise startup logs sorting directly on standalone (no desktopLogsDir, missing .plugin-manager/logs).
      const standaloneBundle = await standaloneCtx.diagnostics.collectBundle({ includeCrashes: true })
      await standaloneBundle.dispose()
      await standaloneFiber.dispose()

      // Exercise installEarlyHostDiagnostics with default logsDir + captureStderr: true + double dispose.
      const disposeEarly = installEarlyHostDiagnostics(ctx, {
        maxFileBytes: 1024 * 1024,
        maxTotalBytes: 2 * 1024 * 1024,
        retentionDays: 7,
        maxEntryChars: 4096,
        captureStderr: true,
      })
      process.stderr.write('early stderr test line\n')

      // Mount DiagnosticsService on a DIFFERENT logsDir so it creates its own writer while sharing exportedSns.
      const altLogsDir = join(root, 'alt-host-logs')
      const fiber = await ctx.plugin(DiagnosticsService, {
        logsDir: altLogsDir,
        desktopLogsDir,
        captureStderr: true,
      })
      const diag = ctx.diagnostics

      // Exercise MCP status transitions, preserved transport, unseen server log, and multiple servers sorting.
      ctx.emit('mcp/connection-status', { serverName: 'zeta', state: 'error', generation: 1, toolCount: 0, observedAt: Date.now() })
      ctx.emit('mcp/connection-status', { serverName: 'alpha', state: 'connecting', generation: 1, toolCount: 0, observedAt: Date.now() })
      diag.log({ level: 'info', process: 'mcp', module: 'mcp', event: 'mcp.connect.completed', msg: 'alpha up', data: { serverName: 'alpha', transport: 'stdio' } })
      ctx.emit('mcp/connection-status', { serverName: 'alpha', state: 'connected', generation: 1, toolCount: 2, observedAt: Date.now() })
      diag.log({ level: 'warn', process: 'mcp', module: 'mcp', event: 'mcp.stderr', msg: 'zeta warn', data: { serverName: 'zeta', transport: 'http' } })
      diag.log({ level: 'info', process: 'mcp', module: 'mcp', event: 'mcp.other', msg: 'zeta info', data: { serverName: 'zeta' } })
      diag.log({ level: 'info', process: 'mcp', module: 'mcp', event: 'mcp.other', msg: 'unseen server info', data: { serverName: 'gamma' } })

      // Exercise nested environment merging across distinct contributors, non-object/empty returns, and replaced-id disposer.
      const d1 = diag.registerEnvironmentContributor('tpcowork', () => ({ tpcowork: { nested: { a: 1 } } }))
      const d2 = diag.registerEnvironmentContributor('tpcowork', () => ({ tpcowork: { nested: { b: 2 } } }))
      d1()
      const dMerge = diag.registerEnvironmentContributor('tpcowork-extra', () => ({ tpcowork: { nested: { c: 3 } } }))
      const dEmpty = diag.registerEnvironmentContributor('empty', () => ({}))
      const dNonObj = diag.registerEnvironmentContributor('non-obj', (() => []) as never)
      const dNonErrThrow = diag.registerEnvironmentContributor('str-throw', () => { throw 'string-boom' })

      // Exercise logSources: archiveDir === 'logs' (file, directory-as-file, missing file, dir),
      // custom file, root archiveDir ('/'), custom dir, and unreadable file.
      const s1 = diag.registerLogSource('src-file', { file: extraJsonlFile, archiveDir: 'logs', process: 'host' })
      const sDirAsFile = diag.registerLogSource('src-dir-as-file', { file: logSourceDir, archiveDir: 'logs', process: 'host' })
      const s2 = diag.registerLogSource('src-missing', { file: join(root, 'missing.jsonl'), archiveDir: 'logs', process: 'host' })
      const s3 = diag.registerLogSource('src-dir', { dir: logSourceDir, archiveDir: 'logs', process: 'host' })
      const sRootArchive = diag.registerLogSource('extra-root', { file: singleFile, archiveDir: '/' })
      const s4 = diag.registerLogSource('extra-single', { file: singleFile, archiveDir: 'single-old' })
      const s5 = diag.registerLogSource('extra-dir', { dir: customDir, archiveDir: 'custom' })
      const s6 = diag.registerLogSource('extra-missing', { file: join(root, 'missing-extra.txt'), archiveDir: 'custom' })
      const sReplaced = diag.registerLogSource('extra-single', { file: singleFile, archiveDir: 'single' })
      s4()

      // Validate all POST /api/diagnostics.bundle body error cases + empty body + valid options.
      for (const payload of [
        '[]',
        JSON.stringify({ maxCompressedBytes: 100 }),
        JSON.stringify({ sessionId: 123 }),
        JSON.stringify({ includeSession: 'yes' }),
        JSON.stringify({ includeCrashes: 'no' }),
      ]) {
        const res = await registeredRoute!.fetch(new Request('http://localhost/api/diagnostics.bundle', {
          method: 'POST',
          body: payload,
        }))
        expect(res.status).toBe(400)
      }
      const emptyOk = await registeredRoute!.fetch(new Request('http://localhost/api/diagnostics.bundle', {
        method: 'POST',
        body: '',
      }))
      expect(emptyOk.status).toBe(200)
      await emptyOk.arrayBuffer()

      const fullReq = await registeredRoute!.fetch(new Request('http://localhost/api/diagnostics.bundle', {
        method: 'POST',
        body: JSON.stringify({
          windowHours: 24,
          maxCompressedBytes: 1024 * 1024,
          sessionId: 'missing-when-no-persistence',
          includeSession: true,
          includeCrashes: true,
          profile: 'full',
        }),
      }))
      expect(fullReq.status).toBe(200)
      const fullZip = unzipSync(Buffer.from(await fullReq.arrayBuffer()))
      const fullManifest = JSON.parse(strFromU8(fullZip['manifest.json']!)) as DiagnosticsManifest
      expect(fullManifest.omitted.some(item => item.includes('sessionPersistence service unavailable'))).toBe(true)
      expect(fullManifest.omitted.some(item => item.includes('truncated to fit per-file crash limit'))).toBe(true)
      expect(fullManifest.topErrors.some(item => item.msg === 'same error' && item.count === 4)).toBe(true)
      const envJson = JSON.parse(strFromU8(fullZip['environment.json']!)) as Record<string, unknown>
      expect(envJson.network).toMatchObject({ httpProxy: 'configured', httpsProxy: 'configured', extraCaCerts: 'configured' })
      expect(envJson.tpcowork).toEqual({ nested: { b: 2, c: 3 } })

      // Exercise session read errors, missing session, failing lineage, missing/failing children, and session trimming under tight cap.
      const bigEvents = Array.from({ length: 120 }, (_, i) => ({
        seq: i + 1,
        type: 'user/message',
        time: 1000 + i,
        data: { text: `event-${String(i)}-${createHash('sha256').update(`ev-${String(i)}`).digest('hex').repeat(4)}` },
      }))
      ctx.provide('sessionPersistence')
      ctx.set('sessionPersistence', {
        open: async (id: SessionId) => {
          const sid = String(id)
          if (sid === 'not-found') {
            const err = new Error('gone')
            err.name = 'SessionPersistenceNotFoundError'
            throw err
          }
          if (sid === 'boom') throw new Error('disk fail')
          if (sid === 'boom-str') throw 'root-str-boom'
          if (sid === 'child-missing') {
            const err = new Error('gone')
            err.name = 'SessionPersistenceNotFoundError'
            throw err
          }
          if (sid === 'child-boom') throw 'child-err-string'
          if (sid === 'child-boom-err') throw new Error('child-disk-err')
          if (sid === 'header-only') {
            return {
              header: {
                version: 4,
                id,
                createdAt: '2026-04-21T00:00:00.000Z',
                cwd: Array.from({ length: 80 }, (_, idx) => createHash('sha256').update(`cwd-${String(idx)}`).digest('hex')).join(''),
                isSeeded: false,
              },
              read: async () => ({ events: [] }),
              close: async () => {},
            }
          }
          if (sid === 'one-huge-event') {
            return {
              header: { version: 4, id, createdAt: '2026-04-21T00:00:00.000Z', isSeeded: false },
              read: async () => ({
                events: [{
                  seq: 1,
                  type: 'user/message',
                  time: 1000,
                  data: { text: Array.from({ length: 80 }, (_, idx) => createHash('sha256').update(`h-${String(idx)}`).digest('hex')).join('') },
                }],
              }),
              close: async () => {},
            }
          }
          return {
            header: {
              version: 4,
              id,
              createdAt: '2026-04-21T00:00:00.000Z',
              isSeeded: false,
              parentSession: brandString<SessionId>('parent-0'),
              origin: 'user',
              agentPreset: 'default',
            },
            read: async () => ({ events: bigEvents }),
            close: async () => {},
          }
        },
      })

      // Collect once before sessionQuery is provided to cover sessionQuery === undefined branch.
      const noQueryBundle = await diag.collectBundle({ includeSession: true, sessionId: 'header-only', includeCrashes: false })
      expect(noQueryBundle.manifest.hasSession).toBe(true)
      await noQueryBundle.dispose()

      ctx.provide('sessionQuery')
      ctx.set('sessionQuery', {
        traceSession: async (id: SessionId) => {
          if (String(id) === 'lineage-boom') throw 'lineage failed'
          if (String(id) === 'lineage-boom-err') throw new Error('lineage error object')
          return {
            session: { header: { id } },
            descendants: [
              { session: { header: { id: brandString<SessionId>('child-missing') } }, descendants: [] },
              { session: { header: { id: brandString<SessionId>('child-boom') } }, descendants: [] },
              { session: { header: { id: brandString<SessionId>('child-boom-err') } }, descendants: [] },
              { session: { header: { id: brandString<SessionId>('') } }, descendants: [] },
              { session: { header: { id } }, descendants: [] },
            ],
          }
        },
      })

      const notFoundBundle = await diag.collectBundle({ includeSession: true, sessionId: 'not-found', includeCrashes: false })
      expect(notFoundBundle.manifest.omitted.some(item => item.includes('not found'))).toBe(true)
      await notFoundBundle.dispose()

      const boomBundle = await diag.collectBundle({ includeSession: true, sessionId: 'boom', includeCrashes: false })
      expect(boomBundle.manifest.omitted.some(item => item.includes('disk fail'))).toBe(true)
      await boomBundle.dispose()

      const boomStrBundle = await diag.collectBundle({ includeSession: true, sessionId: 'boom-str', includeCrashes: false })
      expect(boomStrBundle.manifest.omitted.some(item => item.includes('root-str-boom'))).toBe(true)
      await boomStrBundle.dispose()

      const lineageBoomBundle = await diag.collectBundle({ includeSession: true, sessionId: 'lineage-boom', includeCrashes: false })
      expect(lineageBoomBundle.manifest.omitted.some(item => item.includes('lineage lookup failed'))).toBe(true)
      await lineageBoomBundle.dispose()

      const lineageBoomErrBundle = await diag.collectBundle({ includeSession: true, sessionId: 'lineage-boom-err', includeCrashes: false })
      expect(lineageBoomErrBundle.manifest.omitted.some(item => item.includes('lineage error object'))).toBe(true)
      await lineageBoomErrBundle.dispose()

      // Tight budget forces trimSessionEntryToBudget (partial trim, 0-body trim, header-only trim) and omits extra entries.
      const trimmedBundle = await diag.collectBundle({
        includeSession: true,
        sessionId: 'big-session',
        includeCrashes: false,
        maxCompressedBytes: 9_000,
      })
      expect(trimmedBundle.manifest.omitted.some(item => item.includes('trimmed older events'))).toBe(true)
      await trimmedBundle.dispose()

      // Single huge event that cannot fit leaves only the header line (best === 0 branch).
      const headerOnlyTrim = await diag.collectBundle({
        includeSession: true,
        sessionId: 'one-huge-event',
        includeCrashes: false,
        maxCompressedBytes: 5_000,
      })
      expect(headerOnlyTrim.manifest.hasSession).toBe(true)
      await headerOnlyTrim.dispose()

      // Header-only session with long cwd hits lines.length <= 1 branch inside trimSessionEntryToBudget.
      const noBodyTrim = await diag.collectBundle({
        includeSession: true,
        sessionId: 'header-only',
        includeCrashes: false,
        maxCompressedBytes: 4_800,
      })
      expect(noBodyTrim.manifest.hasSession).toBe(true)
      await noBodyTrim.dispose()

      // Ultra-tight budget forces omitting session entries completely to preserve P0.
      const tinyBundle = await diag.collectBundle({
        includeSession: true,
        sessionId: 'big-session',
        includeCrashes: false,
        maxCompressedBytes: 1_000,
      })
      expect(tinyBundle.manifest.omitted.some(item => item.includes('omitted to preserve P0'))).toBe(true)
      await tinyBundle.dispose()

      // Force POST /api/diagnostics.bundle 500 error path when collectBundle throws.
      const originalCollect = diag.collectBundle.bind(diag)
      diag.collectBundle = async () => { throw new Error('forced collect error') }
      const errRes = await registeredRoute!.fetch(new Request('http://localhost/api/diagnostics.bundle', {
        method: 'POST',
        body: '{}',
      }))
      expect(errRes.status).toBe(500)
      diag.collectBundle = originalCollect

      d2()
      dMerge()
      dEmpty()
      dNonObj()
      dNonErrThrow()
      s1()
      sDirAsFile()
      s2()
      s3()
      sRootArchive()
      s5()
      s6()
      sReplaced()
      await fiber.dispose()
      disposeEarly()
      disposeEarly()
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY
      else process.env.HTTP_PROXY = prevHttpProxy
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = prevHttpsProxy
      if (prevCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS
      else process.env.NODE_EXTRA_CA_CERTS = prevCa
    }
  })
})
