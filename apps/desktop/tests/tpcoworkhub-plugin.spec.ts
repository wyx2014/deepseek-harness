import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { DesktopTpcoworkHubPlugin } from '../src/tpcoworkhub-plugin.ts'

const options = { owner: () => undefined, hostUrl: () => undefined, send: vi.fn(), changed: vi.fn() }

it('keeps the account visibly unavailable when the optional native payload is absent', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const plugin = new DesktopTpcoworkHubPlugin('/missing/tpcoworkhub/desktop.js', options)
    expect(await plugin.state()).toEqual({ status: 'unavailable', phase: 'idle', error: 'failed' })
    expect(await plugin.start()).toEqual({ status: 'unavailable', phase: 'idle', error: 'failed' })
    await plugin.dispose()
  } finally { error.mockRestore() }
})

it('loads the native adapter once and delegates every operation to it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-adapter-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `await new Promise(resolve => setTimeout(resolve, 20));
    export function createDesktopTpcoworkHub(options) {
      let status = 'signed_out';
      const state = () => ({ status, phase: 'idle' });
      return { state: async () => state(),
        start: async () => { status = 'signed_in'; return state() },
        cancel: async () => state(),
        signOut: async () => { status = 'signed_out'; return state() },
        dispose: async () => {},
      };
    }`)
    const plugin = new DesktopTpcoworkHubPlugin(path, options)
    expect(await plugin.state()).toEqual({ status: 'signed_out', phase: 'idle' })
    expect(await plugin.start()).toEqual({ status: 'signed_in', phase: 'idle' })
    expect(await plugin.signOut()).toEqual({ status: 'signed_out', phase: 'idle' })
    await plugin.dispose()
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('reports a failing adapter without throwing into the caller', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-adapter-failure-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `export function createDesktopTpcoworkHub() {
      return { state: async () => { throw new Error('broken') }, start: async () => { throw new Error('broken') },
        cancel: async () => { throw new Error('broken') }, signOut: async () => { throw new Error('broken') }, dispose: async () => {} };
    }`)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const plugin = new DesktopTpcoworkHubPlugin(path, options)
      expect(await plugin.state()).toEqual({ status: 'unavailable', phase: 'idle', error: 'failed' })
      await plugin.dispose()
    } finally { error.mockRestore() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

const HANDOFF_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const HANDOFF_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const HANDOFF_C = 'cccccccccccccccccccccccccccccccc'

it('forwards handleProtocolAuth to the native adapter', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-protocol-auth-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `export function createDesktopTpcoworkHub() {
      const received = [];
      return {
        state: async () => ({ status: 'signed_out', phase: 'idle' }),
        start: async () => ({ status: 'signed_out', phase: 'idle' }),
        cancel: async () => ({ status: 'signed_out', phase: 'idle' }),
        signOut: async () => ({ status: 'signed_out', phase: 'idle' }),
        handleProtocolAuth: async (code) => {
          received.push(code);
          return { status: 'signed_in', phase: 'idle', user: { id: '1', username: received.join(',') } };
        },
        dispose: async () => {},
      };
    }`)
    const plugin = new DesktopTpcoworkHubPlugin(path, options)
    expect(await plugin.handleProtocolAuth(HANDOFF_A)).toEqual({
      status: 'signed_in', phase: 'idle', user: { id: '1', username: HANDOFF_A },
    })
    await plugin.dispose()
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('skips handleProtocolAuth without error when an older plugin omits the method', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-legacy-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `export function createDesktopTpcoworkHub() {
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return { state, start: state, cancel: state, signOut: state, dispose: async () => {} };
    }`)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const plugin = new DesktopTpcoworkHubPlugin(path, options)
      expect(await plugin.handleProtocolAuth(HANDOFF_A)).toBeUndefined()
      expect(error).not.toHaveBeenCalled()
      await plugin.dispose()
    } finally { error.mockRestore() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('queues only the latest handoff code until ready and avoids eager load when idle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-ready-queue-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `export function createDesktopTpcoworkHub() {
      const received = [];
      return {
        state: async () => ({ status: 'signed_out', phase: 'idle' }),
        start: async () => ({ status: 'signed_out', phase: 'idle' }),
        cancel: async () => ({ status: 'signed_out', phase: 'idle' }),
        signOut: async () => ({ status: 'signed_out', phase: 'idle' }),
        handleProtocolAuth: async (code) => {
          received.push(code);
          return { status: 'signed_in', phase: 'idle', user: { id: String(received.length), username: received.join(',') } };
        },
        dispose: async () => {},
      };
    }`)
    // Becoming ready with no queued code must not touch a missing payload.
    const idlePlugin = new DesktopTpcoworkHubPlugin('/missing/tpcoworkhub/desktop.js', options, false)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await idlePlugin.setReady(true)).toBeUndefined()
      expect(error).not.toHaveBeenCalled()
    } finally {
      error.mockRestore()
      await idlePlugin.dispose()
    }

    const plugin = new DesktopTpcoworkHubPlugin(path, options, false)
    expect(await plugin.handleProtocolAuth(HANDOFF_A)).toBeUndefined()
    expect(await plugin.handleProtocolAuth(HANDOFF_B)).toBeUndefined()
    expect(await plugin.setReady(true)).toEqual({
      status: 'signed_in', phase: 'idle', user: { id: '1', username: HANDOFF_B },
    })
    await plugin.dispose()
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('coalesces codes arriving during async load and serializes codes arriving during execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-coalesce-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `await new Promise(resolve => setTimeout(resolve, 20));
    export function createDesktopTpcoworkHub(options) {
      const received = [];
      return {
        state: async () => ({ status: 'signed_out', phase: 'idle' }),
        start: async () => ({ status: 'signed_out', phase: 'idle' }),
        cancel: async () => ({ status: 'signed_out', phase: 'idle' }),
        signOut: async () => ({ status: 'signed_out', phase: 'idle' }),
        handleProtocolAuth: async (code) => {
          received.push(code);
          await options.send('protocol-auth:' + code, {});
          return { status: 'signed_in', phase: 'idle', user: { id: String(received.length), username: received.join(',') } };
        },
        dispose: async () => {},
      };
    }`)
    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<Response>>>()
    const entered = new Map<string, ReturnType<typeof Promise.withResolvers<undefined>>>()
    for (const code of [HANDOFF_A, HANDOFF_B, HANDOFF_C]) {
      gates.set(`protocol-auth:${code}`, Promise.withResolvers<Response>())
      entered.set(`protocol-auth:${code}`, Promise.withResolvers<undefined>())
    }
    const send = vi.fn(async (url: string) => {
      entered.get(url)?.resolve(undefined)
      return gates.get(url)!.promise
    })
    const plugin = new DesktopTpcoworkHubPlugin(path, { ...options, send })
    // Both calls land before the initial ESM import resolves; only HANDOFF_B executes.
    const first = plugin.handleProtocolAuth(HANDOFF_A)
    const second = plugin.handleProtocolAuth(HANDOFF_B)
    await entered.get(`protocol-auth:${HANDOFF_B}`)!.promise
    gates.get(`protocol-auth:${HANDOFF_B}`)!.resolve(new Response(null))
    expect(await Promise.all([first, second])).toEqual([
      { status: 'signed_in', phase: 'idle', user: { id: '1', username: HANDOFF_B } },
      { status: 'signed_in', phase: 'idle', user: { id: '1', username: HANDOFF_B } },
    ])
    // Once HANDOFF_A enters the native adapter, HANDOFF_B is superseded by HANDOFF_C before HANDOFF_A finishes.
    const running = plugin.handleProtocolAuth(HANDOFF_A)
    await entered.get(`protocol-auth:${HANDOFF_A}`)!.promise
    const queuedB = plugin.handleProtocolAuth(HANDOFF_B)
    const queuedC = plugin.handleProtocolAuth(HANDOFF_C)
    gates.get(`protocol-auth:${HANDOFF_A}`)!.resolve(new Response(null))
    await entered.get(`protocol-auth:${HANDOFF_C}`)!.promise
    gates.get(`protocol-auth:${HANDOFF_C}`)!.resolve(new Response(null))
    const results = await Promise.all([running, queuedB, queuedC])
    expect(results[0]).toEqual({
      status: 'signed_in', phase: 'idle', user: { id: '3', username: `${HANDOFF_B},${HANDOFF_A},${HANDOFF_C}` },
    })
    await plugin.dispose()
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('redacts the handoff code and auth URL when native handleProtocolAuth throws', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-redact-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `export function createDesktopTpcoworkHub() {
      let attempt = 0;
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        handleProtocolAuth: async (code) => {
          attempt += 1;
          if (attempt === 1) throw new Error('failed for dsh://auth?code=' + code + ' raw=' + code);
          throw 'string failure dsh://auth/?code=' + code;
        },
        dispose: async () => {},
      };
    }`)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const plugin = new DesktopTpcoworkHubPlugin(path, options)
      expect(await plugin.handleProtocolAuth(HANDOFF_A)).toEqual({ status: 'unavailable', phase: 'idle', error: 'failed' })
      expect(await plugin.handleProtocolAuth(HANDOFF_B)).toEqual({ status: 'unavailable', phase: 'idle', error: 'failed' })
      expect(error).toHaveBeenCalledTimes(2)
      const logged = error.mock.calls.flat().map(String).join(' ')
      expect(logged).not.toContain(HANDOFF_A)
      expect(logged).not.toContain(HANDOFF_B)
      expect(logged).not.toContain(`dsh://auth?code=${HANDOFF_A}`)
      expect(logged).not.toContain(`dsh://auth/?code=${HANDOFF_B}`)
      expect(logged).toContain('[REDACTED]')
      await plugin.dispose()
    } finally { error.mockRestore() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('reports unavailable on missing payload during handleProtocolAuth without logging the code', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const plugin = new DesktopTpcoworkHubPlugin('/missing/tpcoworkhub/desktop.js', options)
    expect(await plugin.handleProtocolAuth(HANDOFF_A)).toEqual({ status: 'unavailable', phase: 'idle', error: 'failed' })
    expect(error).toHaveBeenCalledOnce()
    expect(error.mock.calls.flat().map(String).join(' ')).not.toContain(HANDOFF_A)
    await plugin.dispose()
  } finally { error.mockRestore() }
})

it('pauses delivery if setReady(false) runs while the native adapter is loading and resumes on setReady(true)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-pause-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `await new Promise(resolve => setTimeout(resolve, 20));
    export function createDesktopTpcoworkHub() {
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        handleProtocolAuth: async (code) => ({ status: 'signed_in', phase: 'idle', user: { id: '1', username: code } }),
        dispose: async () => {},
      };
    }`)
    const plugin = new DesktopTpcoworkHubPlugin(path, options)
    const first = plugin.handleProtocolAuth(HANDOFF_A)
    expect(await plugin.setReady(false)).toBeUndefined()
    expect(await first).toBeUndefined()
    expect(await plugin.setReady(true)).toEqual({
      status: 'signed_in', phase: 'idle', user: { id: '1', username: HANDOFF_A },
    })
    await plugin.dispose()
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('clears queued codes and awaits active handleProtocolAuth before disposing the native adapter', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-dispose-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `export function createDesktopTpcoworkHub(options) {
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        handleProtocolAuth: async (code) => {
          await options.send(code, {});
          options.changed({ status: 'signed_in', phase: 'idle' });
          return { status: 'signed_in', phase: 'idle' };
        },
        dispose: async () => { options.changed({ status: 'signed_out', phase: 'idle' }) },
      };
    }`)
    const events: string[] = []
    const entered = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<Response>()
    const plugin = new DesktopTpcoworkHubPlugin(path, {
      ...options,
      send: vi.fn(async () => { entered.resolve(undefined); return finish.promise }),
      changed: (state) => { events.push(state.status) },
    })
    const inFlight = plugin.handleProtocolAuth(HANDOFF_A)
    await entered.promise
    // Queue a second code that must be dropped once dispose() starts.
    void plugin.handleProtocolAuth(HANDOFF_B)
    const disposing = plugin.dispose()
    expect(events).toEqual([])
    finish.resolve(new Response(null))
    await disposing
    await inFlight
    expect(events).toEqual(['signed_in', 'signed_out'])
    expect(await plugin.handleProtocolAuth(HANDOFF_C)).toBeUndefined()
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('delegates installUpdate and forwards updater callbacks to the native adapter', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-install-update-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `export function createDesktopTpcoworkHub(options) {
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        installUpdate: async (version) => {
          if (version === 'reveal') {
            options.revealInstaller?.('/tmp/TP-Cowork.dmg');
            return { ok: true, mode: 'revealed', installerPath: '/tmp/TP-Cowork.dmg' };
          }
          if (version === 'open') {
            const error = await options.openInstaller?.('/tmp/TP-Cowork.exe');
            if (error) return { ok: false, error };
            const quitOk = await options.quitAndLaunchUpdater?.();
            return { ok: Boolean(quitOk), mode: 'launched', installerPath: '/tmp/TP-Cowork.exe' };
          }
          const quitOk = await options.quitAndLaunchUpdater?.(async () => {
            await Promise.resolve();
            options.changed({ status: 'signed_in', phase: 'idle' });
          });
          return { ok: Boolean(quitOk), mode: 'launched', installerPath: '/tmp/TP-Cowork-' + version + '.exe' };
        },
        dispose: async () => {},
      };
    }`)
    const revealInstaller = vi.fn()
    const openInstaller = vi.fn(async () => '')
    const changed = vi.fn()
    const quitAndLaunchUpdater = vi.fn(async (launch?: () => Promise<void> | void) => {
      await launch?.()
      return true
    })
    const plugin = new DesktopTpcoworkHubPlugin(path, {
      ...options, changed, quitAndLaunchUpdater, openInstaller, revealInstaller,
    })
    expect(await plugin.installUpdate('reveal')).toEqual({
      ok: true, mode: 'revealed', installerPath: '/tmp/TP-Cowork.dmg',
    })
    expect(revealInstaller).toHaveBeenCalledExactlyOnceWith('/tmp/TP-Cowork.dmg')
    expect(await plugin.installUpdate('open')).toEqual({
      ok: true, mode: 'launched', installerPath: '/tmp/TP-Cowork.exe',
    })
    expect(openInstaller).toHaveBeenCalledExactlyOnceWith('/tmp/TP-Cowork.exe')
    expect(quitAndLaunchUpdater).toHaveBeenNthCalledWith(1)
    expect(await plugin.installUpdate('1.2.3')).toEqual({
      ok: true, mode: 'launched', installerPath: '/tmp/TP-Cowork-1.2.3.exe',
    })
    expect(quitAndLaunchUpdater).toHaveBeenCalledTimes(2)
    expect(changed).toHaveBeenCalledExactlyOnceWith({ status: 'signed_in', phase: 'idle' })
    await plugin.dispose()
    expect(await plugin.installUpdate('1.2.3')).toEqual({ ok: false, error: 'unsupported' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('returns unsupported without throwing when payload is missing or older plugin omits installUpdate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-install-legacy-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `export function createDesktopTpcoworkHub() {
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return { state, start: state, cancel: state, signOut: state, dispose: async () => {} };
    }`)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const legacy = new DesktopTpcoworkHubPlugin(path, options)
      expect(await legacy.installUpdate('1.2.3')).toEqual({ ok: false, error: 'unsupported' })
      expect(error).not.toHaveBeenCalled()
      await legacy.dispose()

      const missing = new DesktopTpcoworkHubPlugin('/missing/tpcoworkhub/desktop.js', options)
      expect(await missing.installUpdate('1.2.3')).toEqual({ ok: false, error: 'unsupported' })
      expect(error).toHaveBeenCalledOnce()
      await missing.dispose()
    } finally { error.mockRestore() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('catches unexpected native installUpdate exceptions without throwing into the caller', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-install-error-'))
  try {
    const path = join(root, 'desktop.mjs')
    await writeFile(path, `export function createDesktopTpcoworkHub() {
      let attempt = 0;
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        installUpdate: async () => {
          attempt += 1;
          if (attempt === 1) throw new Error('checksum mismatch');
          throw 'opaque failure';
        },
        dispose: async () => {},
      };
    }`)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const plugin = new DesktopTpcoworkHubPlugin(path, options)
      expect(await plugin.installUpdate('1.2.3')).toEqual({ ok: false, error: 'checksum mismatch' })
      expect(await plugin.installUpdate('1.2.3')).toEqual({ ok: false, error: 'failed' })
      expect(error).toHaveBeenCalledTimes(2)
      await plugin.dispose()
    } finally { error.mockRestore() }
  } finally { await rm(root, { recursive: true, force: true }) }
})
