/** Main-process `tpcoworkhub:install-update` IPC validation, reveal, and graceful quit-and-launch handoff. */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TPCOWORK_HUB_IPC } from '../src/tpcoworkhub-protocol.ts'

type InvokeEvent = { sender?: unknown; senderFrame: { url: string } | null }
type InvokeHandler = (event: InvokeEvent, ...args: unknown[]) => unknown

const state = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const events: string[] = []
  const handlers = new Map<string, InvokeHandler>()
  let mainWindow: {
    webContents: { id: number; mainFrame: { url: string } }
    hide: ReturnType<typeof vi.fn>
    close: () => boolean
  } | undefined
  let hostStopGate = Promise.withResolvers<undefined>()
  let hostStopping = Promise.withResolvers<undefined>()
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    name: 'TP Cowork',
    requestSingleInstanceLock: () => true,
    releaseSingleInstanceLock: vi.fn(() => { events.push('app.releaseSingleInstanceLock') }),
    setAsDefaultProtocolClient: vi.fn(),
    setAppUserModelId: vi.fn(),
    whenReady: () => Promise.resolve(),
    getLocale: () => 'en-US',
    getVersion: () => '1.0.0',
    setAboutPanelOptions: vi.fn(),
    getAppPath: () => state.appPath,
    getPath: (name: string) => `/desktop-test-${name}`,
    setAppLogsPath: vi.fn(),
    getPreferredSystemLanguages: () => ['en-US'],
    exit: vi.fn(),
    quit: vi.fn(() => {
      events.push('app.quit')
      const event = { preventDefault: vi.fn() }
      app.emit('before-quit', event)
      state.beforeQuitPrevented.push(event.preventDefault.mock.calls.length > 0)
    }),
  })
  return {
    app,
    appPath: '/development-app',
    events,
    handlers,
    beforeQuitPrevented: [] as boolean[],
    showWorkspace: vi.fn(),
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
    showErrorBox: vi.fn(),
    writeCrashReport: vi.fn(async () => undefined),
    showMessageBox: vi.fn(async () => ({ response: 1, checkboxChecked: false })),
    inspectQuit: vi.fn(async () => ({ activeTasks: true, scheduledTasks: true })),
    browserDispose: vi.fn(async () => { events.push('browser.dispose') }),
    platformDispose: vi.fn(async () => { events.push('platform.dispose') }),
    hostStop: vi.fn(async () => {
      events.push('host.stop.start')
      hostStopping.resolve(undefined)
      await hostStopGate.promise
      events.push('host.stop.done')
    }),
    get mainWindow() { return mainWindow },
    set mainWindow(value) { mainWindow = value },
    get hostStopGate() { return hostStopGate },
    set hostStopGate(value) { hostStopGate = value },
    get hostStopping() { return hostStopping },
    set hostStopping(value) { hostStopping = value },
  }
})

vi.mock('../src/web-document.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/web-document.ts')>(),
  authenticateWebHost: async () => 'test-cookie',
  serveWebDocument: vi.fn(),
  forwardWebRequest: vi.fn(),
}))
vi.mock('../src/crash-report.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/crash-report.ts')>(),
  writeCrashReport: state.writeCrashReport,
  pruneCrashReports: vi.fn(async () => {}),
}))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    clipboard: { writeText: vi.fn() },
    app: state.app,
    powerMonitor: { on: vi.fn(), off: vi.fn() },
    BrowserWindow: class extends EventEmitter {
      webContents = {
        id: 1,
        mainFrame: { url: 'dsh-app://app/' },
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
        send: vi.fn(),
        isDestroyed: () => false,
        openDevTools: vi.fn(),
      }
      constructor() {
        super()
        state.mainWindow = this
      }
      static getAllWindows() { return [] }
      isDestroyed() { return false }
      isMinimized() { return false }
      isVisible() { return true }
      restore = vi.fn()
      focus = vi.fn()
      moveTop = vi.fn()
      hide = vi.fn(() => { state.events.push('window.hide') })
      show = state.showWorkspace
      showInactive = vi.fn()
      async loadURL() {}
      close() {
        const event = { preventDefault: vi.fn() }
        this.emit('close', event)
        return event.preventDefault.mock.calls.length === 0
      }
    },
    net: { fetch: vi.fn() },
    nativeTheme: { themeSource: 'system', shouldUseDarkColors: false },
    session: {
      defaultSession: {
        setPermissionCheckHandler: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
        webRequest: { onBeforeSendHeaders: vi.fn() },
      },
    },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: InvokeHandler) => { state.handlers.set(channel, handler) },
      on: vi.fn(),
    },
    dialog: { showErrorBox: state.showErrorBox, showMessageBox: state.showMessageBox },
    Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })), setApplicationMenu: vi.fn() },
    nativeImage: {
      createFromPath: (path: string) => ({
        path, isEmpty: () => false,
        resize: (options: { width: number; height: number }) => ({ path, width: options.width, height: options.height }),
      }),
    },
    shell: { openExternal: vi.fn(async () => {}), openPath: state.openPath, showItemInFolder: state.showItemInFolder },
  }
})
vi.mock('../src/tray.ts', () => ({ DesktopTray: class { relabel() {} dispose() {} }, LINUX_TRAY_ICON_SIZE: 64 }))
vi.mock('../src/paths.ts', () => ({ resolveDesktopPaths: () => ({ profile: '/profile' }) }))
vi.mock('../src/settings.ts', () => ({ readDesktopSettings: () => ({ updates: { allowTestAuthPopupWindow: false } }) }))
vi.mock('../src/login-shell-environment.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/login-shell-environment.ts')>(),
  readDesktopLoginShellEnvironment: async (base: NodeJS.ProcessEnv) => ({ environment: base, failures: [] }),
}))
vi.mock('../src/project-manager.ts', () => ({
  DesktopProjectManager: class { applyRelease = vi.fn(async () => {}) },
}))
vi.mock('../src/browser-plugin.ts', () => ({
  DesktopBrowserPlugin: class {
    request = vi.fn()
    dispose = state.browserDispose
  },
}))
vi.mock('../src/platform-view.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/platform-view.ts')>(),
  DesktopPlatformView: class {
    notifyLocaleChanged() {}
    setSession() {}
    setBounds() {}
    close() {}
    closeAndWait = vi.fn(async () => {})
    dispose = state.platformDispose
  },
}))
vi.mock('../src/host-process.ts', () => ({
  DesktopHostFatalError: class extends Error {},
  DesktopHostUncleanExitError: class extends Error {},
  DesktopHostProcess: class {
    async start() {
      return {
        url: 'http://127.0.0.1:3080/?token=test',
        injections: [{ kind: 'global', name: '__DSH_DESKTOP_LOGIN_ENTRY__', value: 'application' }],
      }
    }
    stop = state.hostStop
    inspectQuit = state.inspectQuit
  },
}))
vi.mock('../src/welcome-backend.ts', () => ({
  connectDesktopWelcome: async () => ({
    analyticsEnabled: async () => false,
    readLocalePreference: async () => null,
    read: async () => ({ loggedIn: true, hasApiKey: true, writable: true, localePreference: null }),
    save: async () => ({ ok: true }),
    account: {
      watch: () => () => {},
      state: async () => ({ status: 'signed-in', attempt: null, links: { usageUrl: '', topUpUrl: '' } }),
    },
  }),
}))
vi.mock('../src/update-dialog.ts', () => ({ DesktopUpdateDialog: class { dispose() {} } }))
vi.mock('../src/update-coordinator.ts', () => ({
  DesktopUpdateCoordinator: class {
    state = { phase: 'idle' }
    check = vi.fn(async () => this.state)
    dispose = vi.fn()
  },
}))

const tempDirectories: string[] = []

async function bootAppWithPlugin(pluginSource: string): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'desktop-tpcoworkhub-update-'))
  tempDirectories.push(root)
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'tp-cowork', version: '1.0.0' }))
  await mkdir(join(root, 'lib', 'tpcoworkhub'), { recursive: true })
  await writeFile(join(root, 'lib', 'tpcoworkhub', 'desktop.js'), pluginSource)

  vi.resetModules()
  vi.clearAllMocks()
  vi.stubEnv('DSH_CLIENT_VERSION', '1.2.3')
  vi.stubEnv('DSH_DESKTOP_UPDATE_JOURNAL_DIR', undefined)
  vi.stubGlobal('process', { ...process, platform: 'win32', resourcesPath: '/desktop-test-resources', argv: ['tp-cowork'] })
  state.app.removeAllListeners()
  state.appPath = root
  state.events.length = 0
  state.handlers.clear()
  state.beforeQuitPrevented.length = 0
  state.mainWindow = undefined
  state.hostStopGate = Promise.withResolvers<undefined>()
  state.hostStopping = Promise.withResolvers<undefined>()

  await import('../src/main.ts')
  await vi.waitFor(() => { expect(state.showWorkspace).toHaveBeenCalledOnce() })
}

function ownedEvent(): InvokeEvent {
  return { sender: state.mainWindow!.webContents, senderFrame: state.mainWindow!.webContents.mainFrame }
}

afterEach(async () => {
  state.hostStopGate.resolve(undefined)
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (tempDirectories.length > 0) {
    const directory = tempDirectories.pop()
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }
})

describe('desktop tpcoworkhub update handoff', () => {
  it('rejects untrusted IPC senders and invalid version arguments before loading the plugin', async () => {
    await bootAppWithPlugin(`export function createDesktopTpcoworkHub() {
      throw new Error('plugin must not be loaded for rejected IPC');
    }`)
    const handler = state.handlers.get(TPCOWORK_HUB_IPC.installUpdate)!
    expect(handler).toBeTypeOf('function')

    // Reject missing frame, wrong scheme/host, child frame, and foreign webContents.
    expect(() => handler({ sender: state.mainWindow!.webContents, senderFrame: null }, '1.2.3')).toThrow('rejected IPC')
    expect(() => handler({ sender: state.mainWindow!.webContents, senderFrame: { url: 'dsh-app://shell/' } }, '1.2.3')).toThrow('rejected IPC')
    expect(() => handler({ sender: state.mainWindow!.webContents, senderFrame: { url: 'https://evil.example/' } }, '1.2.3')).toThrow('rejected IPC')
    expect(() => handler({ sender: state.mainWindow!.webContents, senderFrame: { url: 'dsh-app://app/child' } }, '1.2.3')).toThrow('rejected IPC')
    expect(() => handler({ sender: {}, senderFrame: state.mainWindow!.webContents.mainFrame }, '1.2.3')).toThrow('rejected IPC')

    // Reject empty, whitespace, oversized (>64), and non-string versions.
    for (const invalid of ['', '   ', 'v'.repeat(65), null, undefined, 123, { version: '1.2.3' }]) {
      expect(() => handler(ownedEvent(), invalid)).toThrow('invalid update version')
    }
  })

  it('passes revealInstaller through to shell.showItemInFolder and accepts 64-char versions', async () => {
    await bootAppWithPlugin(`export function createDesktopTpcoworkHub(options) {
      const state = async () => ({ status: 'signed_in', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        installUpdate: async (version) => {
          const installerPath = '/downloads/TP-Cowork-' + version + '.dmg';
          options.revealInstaller?.(installerPath);
          return { ok: true, mode: 'revealed', installerPath };
        },
        dispose: async () => {},
      };
    }`)
    const version = 'v'.repeat(64)
    const result = await state.handlers.get(TPCOWORK_HUB_IPC.installUpdate)!(ownedEvent(), version)
    expect(result).toEqual({ ok: true, mode: 'revealed', installerPath: `/downloads/TP-Cowork-${version}.dmg` })
    expect(state.showItemInFolder).toHaveBeenCalledExactlyOnceWith(`/downloads/TP-Cowork-${version}.dmg`)
    expect(state.app.quit).not.toHaveBeenCalled()
  })

  it('passes openInstaller through to shell.openPath and accepts 64-char versions', async () => {
    await bootAppWithPlugin(`export function createDesktopTpcoworkHub(options) {
      const state = async () => ({ status: 'signed_in', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        installUpdate: async (version) => {
          const installerPath = '/downloads/TP-Cowork-' + version + '.exe';
          const error = await options.openInstaller?.(installerPath);
          if (error) return { ok: false, error };
          return { ok: true, mode: 'launched', installerPath };
        },
        dispose: async () => {},
      };
    }`)
    const version = 'v'.repeat(64)
    state.openPath.mockResolvedValueOnce('')
    expect(await state.handlers.get(TPCOWORK_HUB_IPC.installUpdate)!(ownedEvent(), version)).toEqual({
      ok: true, mode: 'launched', installerPath: `/downloads/TP-Cowork-${version}.exe`,
    })
    expect(state.openPath).toHaveBeenCalledExactlyOnceWith(`/downloads/TP-Cowork-${version}.exe`)
    state.openPath.mockResolvedValueOnce('Access is denied')
    expect(await state.handlers.get(TPCOWORK_HUB_IPC.installUpdate)!(ownedEvent(), '1.2.4')).toEqual({
      ok: false, error: 'Access is denied',
    })
    expect(state.app.quit).not.toHaveBeenCalled()
  })

  it('returns unsupported for older native plugins without installUpdate', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await bootAppWithPlugin(`export function createDesktopTpcoworkHub() {
      const state = async () => ({ status: 'signed_in', phase: 'idle' });
      return { state, start: state, cancel: state, signOut: state, dispose: async () => {} };
    }`)
    const result = await state.handlers.get(TPCOWORK_HUB_IPC.installUpdate)!(ownedEvent(), '1.2.3')
    expect(result).toEqual({ ok: false, error: 'unsupported' })
    expect(errorSpy).not.toHaveBeenCalled()
    expect(state.app.quit).not.toHaveBeenCalled()
  })

  it('releases single-instance lock and quits cleanly when quitAndLaunchUpdater is called without a launcher', async () => {
    const events = state.events
    vi.stubGlobal('__TEST_UPDATER_HOOKS__', { record: (name: string) => { events.push(name) } })
    await bootAppWithPlugin(`export function createDesktopTpcoworkHub(options) {
      const state = async () => ({ status: 'signed_in', phase: 'idle' });
      return {
        state, start: state, cancel: async () => { globalThis.__TEST_UPDATER_HOOKS__.record('plugin.cancel'); return state(); }, signOut: state,
        installUpdate: async (version) => {
          const ok = await options.quitAndLaunchUpdater?.();
          return { ok, mode: 'launched', installerPath: '/tmp/setup-' + version + '.exe' };
        },
        dispose: async () => { globalThis.__TEST_UPDATER_HOOKS__.record('plugin.dispose'); },
      };
    }`)
    state.hostStopGate.resolve(undefined)
    expect(await state.handlers.get(TPCOWORK_HUB_IPC.installUpdate)!(ownedEvent(), '2.0.0')).toEqual({
      ok: true, mode: 'launched', installerPath: '/tmp/setup-2.0.0.exe',
    })
    expect(state.app.releaseSingleInstanceLock).toHaveBeenCalledOnce()
    expect(state.app.quit).toHaveBeenCalledOnce()
    expect(state.beforeQuitPrevented).toEqual([false])
    expect(events).not.toContain('plugin.cancel')
    const idx = (name: string): number => events.indexOf(name)
    expect(idx('plugin.dispose')).toBeLessThan(idx('host.stop.start'))
    expect(idx('host.stop.done')).toBeLessThan(idx('app.releaseSingleInstanceLock'))
    expect(idx('app.releaseSingleInstanceLock')).toBeLessThan(idx('app.quit'))
  })

  it('completes graceful shutdown, releases lock, awaits async launch() once, and returns false on concurrent calls', async () => {
    const events = state.events
    const launchGate = Promise.withResolvers<undefined>()
    const launchStarted = Promise.withResolvers<undefined>()
    const launchHook = vi.fn(async () => {
      events.push('updater.launch.start')
      launchStarted.resolve(undefined)
      await launchGate.promise
      events.push('updater.launch.done')
    })
    const secondLaunchHook = vi.fn(() => { events.push('updater.launch.second') })
    let secondResult: boolean | undefined
    vi.stubGlobal('__TEST_UPDATER_HOOKS__', {
      launchHook,
      secondLaunchHook,
      record: (name: string) => { events.push(name) },
      setSecondResult: (value: boolean) => { secondResult = value },
    })

    await bootAppWithPlugin(`export function createDesktopTpcoworkHub(options) {
      const state = async () => ({ status: 'signed_in', phase: 'idle' });
      return {
        state, start: state, cancel: async () => { globalThis.__TEST_UPDATER_HOOKS__.record('plugin.cancel'); return state(); }, signOut: state,
        installUpdate: async (version) => {
          const hooks = globalThis.__TEST_UPDATER_HOOKS__;
          const pending = options.quitAndLaunchUpdater?.(hooks.launchHook);
          // A second call while quitting must return false and must not replace the launcher.
          hooks.setSecondResult(await options.quitAndLaunchUpdater?.(hooks.secondLaunchHook));
          const ok = await pending;
          return { ok, mode: 'launched', installerPath: '/tmp/setup-' + version + '.exe' };
        },
        dispose: async () => { globalThis.__TEST_UPDATER_HOOKS__.record('plugin.dispose'); },
      };
    }`)

    const pending = Promise.resolve(state.handlers.get(TPCOWORK_HUB_IPC.installUpdate)!(ownedEvent(), '2.0.0'))
    await state.hostStopping.promise

    // While Host is still shutting down, cleanup has started but lock release, launch(), and app.quit() have not run yet.
    expect(state.mainWindow!.hide).toHaveBeenCalledOnce()
    expect(state.app.releaseSingleInstanceLock).not.toHaveBeenCalled()
    expect(launchHook).not.toHaveBeenCalled()
    expect(state.app.quit).not.toHaveBeenCalled()
    // Closing the main window while quitting for an update must not be vetoed to tray.
    expect(state.mainWindow!.close()).toBe(true)

    // Release Host shutdown and confirm app.quit() waits for the async launch() hook.
    state.hostStopGate.resolve(undefined)
    await launchStarted.promise
    expect(state.app.releaseSingleInstanceLock).toHaveBeenCalledOnce()
    expect(state.app.quit).not.toHaveBeenCalled()

    launchGate.resolve(undefined)
    expect(await pending).toEqual({ ok: true, mode: 'launched', installerPath: '/tmp/setup-2.0.0.exe' })

    expect(secondResult).toBe(false)
    expect(launchHook).toHaveBeenCalledOnce()
    expect(secondLaunchHook).not.toHaveBeenCalled()
    expect(state.app.quit).toHaveBeenCalledOnce()
    expect(state.beforeQuitPrevented).toEqual([false])
    expect(state.showMessageBox).not.toHaveBeenCalled()
    expect(state.inspectQuit).not.toHaveBeenCalled()
    expect(events).not.toContain('plugin.cancel')

    const idx = (name: string): number => events.indexOf(name)
    expect(idx('window.hide')).toBeLessThan(idx('updater.launch.start'))
    expect(idx('plugin.dispose')).toBeLessThan(idx('host.stop.start'))
    expect(idx('host.stop.done')).toBeLessThan(idx('browser.dispose'))
    expect(idx('browser.dispose')).toBeLessThan(idx('app.releaseSingleInstanceLock'))
    expect(idx('platform.dispose')).toBeLessThan(idx('app.releaseSingleInstanceLock'))
    expect(idx('app.releaseSingleInstanceLock')).toBeLessThan(idx('updater.launch.start'))
    expect(idx('updater.launch.start')).toBeLessThan(idx('updater.launch.done'))
    expect(idx('updater.launch.done')).toBeLessThan(idx('app.quit'))
  })

  it.each([
    ['sync throw', () => { throw new Error('spawn EACCES') }],
    ['async rejection', async () => { await Promise.resolve(); throw new Error('async launch failed') }],
  ])('logs, reports, shows an error box, quits, and rejects when launch() fails (%s)', async (_label, impl) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failingLaunch = vi.fn(impl)
    const expectedMessage = _label === 'sync throw' ? 'spawn EACCES' : 'async launch failed'
    vi.stubGlobal('__TEST_FAILING_LAUNCH__', failingLaunch)

    await bootAppWithPlugin(`export function createDesktopTpcoworkHub(options) {
      const state = async () => ({ status: 'signed_in', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        installUpdate: async () => {
          await options.quitAndLaunchUpdater?.(globalThis.__TEST_FAILING_LAUNCH__);
          return { ok: true, mode: 'launched' };
        },
        dispose: async () => {},
      };
    }`)

    state.hostStopGate.resolve(undefined)
    const result = await state.handlers.get(TPCOWORK_HUB_IPC.installUpdate)!(ownedEvent(), '2.0.1')

    expect(result).toEqual({ ok: false, error: expectedMessage })
    expect(failingLaunch).toHaveBeenCalledOnce()
    expect(state.app.releaseSingleInstanceLock).toHaveBeenCalledOnce()
    expect(state.writeCrashReport).toHaveBeenCalledOnce()
    expect(state.showErrorBox).toHaveBeenCalledOnce()
    expect(state.app.quit).toHaveBeenCalledOnce()
    expect(state.beforeQuitPrevented).toEqual([false])
    expect(errorSpy).toHaveBeenCalledWith('Desktop updater launch failed', expect.objectContaining({ message: expectedMessage }))
  })
})
