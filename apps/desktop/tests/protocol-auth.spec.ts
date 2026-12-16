/** Cross-platform `dsh://` custom-protocol handoff through the Desktop shell main entrypoint. */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElectronBuilderConfig } from '../scripts/electron-builder-config.mjs'

const VALID_CODE_A = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
const VALID_CODE_B = '0123456789abcdef_GHIJKLMNOP-qrstuvwx'

const state = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  return {
    app: new EventEmitter(),
    appPath: '/development-app',
    ownsInstance: true,
    whenReady: Promise.resolve(),
    hostStarted: Promise.withResolvers<undefined>(),
    hostReady: Promise.resolve(),
    showWorkspace: vi.fn(),
    focusWorkspace: vi.fn(),
    quit: vi.fn(),
    changedEvents: [] as unknown[],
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
  writeCrashReport: vi.fn(async () => undefined),
  pruneCrashReports: vi.fn(async () => {}),
}))
vi.mock('electron', () => ({
  clipboard: { writeText: vi.fn() },
  app: Object.assign(state.app, {
    isPackaged: true,
    name: 'TP Cowork',
    requestSingleInstanceLock: () => state.ownsInstance,
    setAsDefaultProtocolClient: vi.fn(),
    setAppUserModelId: vi.fn(),
    whenReady: () => state.whenReady,
    getLocale: () => 'en-US',
    getVersion: () => '1.0.0',
    setAboutPanelOptions: vi.fn(),
    getAppPath: () => state.appPath,
    getPath: (name: string) => `/desktop-test-${name}`,
    setAppLogsPath: vi.fn(),
    getPreferredSystemLanguages: () => ['en-US'],
    quit: state.quit,
    exit: vi.fn(),
  }),
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  BrowserWindow: class {
    webContents = {
      id: 1,
      mainFrame: { url: 'dsh-app://app/' },
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      send: vi.fn((channel: string, payload: unknown) => {
        if (channel === 'tpcoworkhub:changed') state.changedEvents.push(payload)
      }),
      isDestroyed: () => false,
      openDevTools: vi.fn(),
    }
    static getAllWindows() { return [] }
    once() { return this }
    on() { return this }
    isDestroyed() { return false }
    isMinimized() { return false }
    isVisible() { return true }
    restore = vi.fn()
    focus = state.focusWorkspace
    moveTop = vi.fn()
    hide = vi.fn()
    show = state.showWorkspace
    showInactive = vi.fn()
    async loadURL() {}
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
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  dialog: { showErrorBox: vi.fn(), showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })) },
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })), setApplicationMenu: vi.fn() },
  nativeImage: {
    createFromPath: (path: string) => ({
      path,
      isEmpty: () => false,
      resize: (options: { width: number; height: number }) => ({ path, width: options.width, height: options.height }),
    }),
  },
  shell: { openExternal: vi.fn(async () => {}) },
}))
vi.mock('../src/tray.ts', () => ({ DesktopTray: class { relabel() {} dispose() {} }, LINUX_TRAY_ICON_SIZE: 64 }))
vi.mock('../src/paths.ts', () => ({ resolveDesktopPaths: () => ({ profile: '/profile' }) }))
vi.mock('../src/settings.ts', () => ({ readDesktopSettings: () => ({ updates: { allowTestAuthPopupWindow: false } }) }))
vi.mock('../src/login-shell-environment.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/login-shell-environment.ts')>(),
  readDesktopLoginShellEnvironment: async (base: NodeJS.ProcessEnv) => ({ environment: base, failures: [] }),
}))
vi.mock('../src/project-manager.ts', () => ({
  DesktopProjectManager: class {
    applyRelease = vi.fn(async () => {})
    canRecoverProfile = vi.fn(() => true)
  },
}))
vi.mock('../src/host-process.ts', () => ({
  DesktopHostFatalError: class extends Error {},
  DesktopHostUncleanExitError: class extends Error {},
  DesktopHostProcess: class {
    async start() {
      state.hostStarted.resolve(undefined)
      await state.hostReady
      return {
        url: 'http://127.0.0.1:3080/?token=test',
        injections: [{ kind: 'global', name: '__DSH_DESKTOP_LOGIN_ENTRY__', value: 'application' }],
      }
    }
    stop = vi.fn(async () => {})
  },
}))
vi.mock('../src/welcome-backend.ts', () => ({
  connectDesktopWelcome: async () => ({
    analyticsEnabled: async () => false,
    readLocalePreference: async () => null,
    read: async () => ({ loggedIn: false, hasApiKey: false, writable: true, localePreference: null }),
    save: async () => ({ ok: true }),
    account: {
      watch: () => () => {},
      state: async () => ({ status: 'signed-out', attempt: null, links: { usageUrl: '', topUpUrl: '' } }),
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

async function createPluginApp(pluginSource: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'desktop-protocol-auth-app-'))
  tempDirectories.push(root)
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'tp-cowork', version: '1.0.0' }))
  await mkdir(join(root, 'lib', 'tpcoworkhub'), { recursive: true })
  await writeFile(join(root, 'lib', 'tpcoworkhub', 'desktop.js'), pluginSource)
  return root
}

function resetHarness(appPath: string): void {
  vi.resetModules()
  vi.clearAllMocks()
  vi.stubEnv('DSH_CLIENT_VERSION', '1.2.3')
  vi.stubEnv('DSH_DESKTOP_UPDATE_JOURNAL_DIR', undefined)
  state.app.removeAllListeners()
  state.appPath = appPath
  state.ownsInstance = true
  state.whenReady = Promise.resolve()
  state.hostStarted = Promise.withResolvers<undefined>()
  state.hostReady = Promise.resolve()
  state.changedEvents.length = 0
}

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (tempDirectories.length > 0) {
    const directory = tempDirectories.pop()
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }
})

describe('desktop custom-protocol auth handoff', () => {
  it('buffers macOS cold-start open-url before whenReady and delivers the latest code once Host is ready', async () => {
    const appPath = await createPluginApp(`export function createDesktopTpcoworkHub(options) {
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        handleProtocolAuth: async (code) => {
          const next = { status: 'signed_in', phase: 'idle', user: { id: options.hostUrl() ?? 'missing', username: code } };
          options.changed(next);
          return next;
        },
        dispose: async () => {},
      };
    }`)
    resetHarness(appPath)
    vi.stubGlobal('process', { ...process, platform: 'darwin', resourcesPath: '/desktop-test-resources', argv: ['TP Cowork'] })
    const readyGate = Promise.withResolvers<undefined>()
    const hostGate = Promise.withResolvers<undefined>()
    state.whenReady = readyGate.promise
    state.hostReady = hostGate.promise

    await import('../src/main.ts')
    // Emit two cold-start open-url events before Electron emits ready.
    const preventFirst = vi.fn()
    const preventSecond = vi.fn()
    state.app.emit('open-url', { preventDefault: preventFirst }, `dsh://auth?code=${VALID_CODE_A}`)
    state.app.emit('open-url', { preventDefault: preventSecond }, `dsh://auth/?code=${VALID_CODE_B}`)
    expect(preventFirst).toHaveBeenCalledOnce()
    expect(preventSecond).toHaveBeenCalledOnce()
    expect(state.changedEvents).toHaveLength(0)

    readyGate.resolve(undefined)
    // Host is still pending; plugin must not execute until Host is ready.
    await state.hostStarted.promise
    expect(state.changedEvents).toHaveLength(0)

    hostGate.resolve(undefined)
    await vi.waitFor(() => { expect(state.changedEvents).toHaveLength(1) })
    expect(state.changedEvents[0]).toEqual({
      status: 'signed_in',
      phase: 'idle',
      user: { id: 'http://127.0.0.1:3080/?token=test', username: VALID_CODE_B },
    })
  })

  it('handles warm macOS open-url for open, valid auth, and malformed URLs without leaking secrets', async () => {
    const appPath = await createPluginApp(`export function createDesktopTpcoworkHub(options) {
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        handleProtocolAuth: async (code) => {
          const next = { status: 'signed_in', phase: 'idle', user: { id: 'ok', username: code } };
          options.changed(next);
          return next;
        },
        dispose: async () => {},
      };
    }`)
    resetHarness(appPath)
    vi.stubGlobal('process', { ...process, platform: 'darwin', resourcesPath: '/desktop-test-resources', argv: ['TP Cowork'] })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await import('../src/main.ts')
    await vi.waitFor(() => { expect(state.showWorkspace).toHaveBeenCalledOnce() })
    state.showWorkspace.mockClear()
    state.focusWorkspace.mockClear()

    // dsh://open and dsh://open/ only focus the window.
    state.app.emit('open-url', { preventDefault: vi.fn() }, 'dsh://open')
    state.app.emit('open-url', { preventDefault: vi.fn() }, 'dsh://open/')
    expect(state.showWorkspace).toHaveBeenCalledTimes(2)
    expect(state.focusWorkspace).toHaveBeenCalledTimes(2)
    expect(state.changedEvents).toHaveLength(0)

    // Invalid URLs neither focus nor invoke the plugin, and never log the URL or code.
    const invalidUrl = `dsh://auth?code=${VALID_CODE_A}&extra=1`
    state.app.emit('open-url', { preventDefault: vi.fn() }, invalidUrl)
    state.app.emit('open-url', { preventDefault: vi.fn() }, 'dsh://unknown')
    expect(state.showWorkspace).toHaveBeenCalledTimes(2)
    expect(state.changedEvents).toHaveLength(0)

    // Valid auth focuses the window and forwards the code to the plugin.
    state.app.emit('open-url', { preventDefault: vi.fn() }, `dsh://auth?code=${VALID_CODE_A}`)
    expect(state.showWorkspace).toHaveBeenCalledTimes(3)
    expect(state.focusWorkspace).toHaveBeenCalledTimes(3)
    await vi.waitFor(() => { expect(state.changedEvents).toHaveLength(1) })
    expect(state.changedEvents[0]).toEqual({
      status: 'signed_in', phase: 'idle', user: { id: 'ok', username: VALID_CODE_A },
    })

    const allLogs = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls].flat().map(String).join(' ')
    expect(allLogs).not.toContain(VALID_CODE_A)
    expect(allLogs).not.toContain('dsh://auth')
  })

  it.each(['win32', 'linux'] as const)('handles warm %s second-instance with protocol URLs and plain relaunches', async (platform) => {
    const appPath = await createPluginApp(`export function createDesktopTpcoworkHub(options) {
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        handleProtocolAuth: async (code) => {
          const next = { status: 'signed_in', phase: 'idle', user: { id: 'ok', username: code } };
          options.changed(next);
          return next;
        },
        dispose: async () => {},
      };
    }`)
    resetHarness(appPath)
    vi.stubGlobal('process', { ...process, platform, resourcesPath: '/desktop-test-resources', argv: ['tp-cowork'] })

    await import('../src/main.ts')
    await vi.waitFor(() => { expect(state.showWorkspace).toHaveBeenCalledOnce() })
    state.showWorkspace.mockClear()
    state.focusWorkspace.mockClear()

    // Plain relaunch and dsh://open each focus once without touching the plugin.
    state.app.emit('second-instance', {}, ['tp-cowork'])
    state.app.emit('second-instance', {}, ['tp-cowork', 'dsh://open'])
    state.app.emit('second-instance', {}, ['tp-cowork', 'dsh://auth?code=too-short'])
    expect(state.showWorkspace).toHaveBeenCalledTimes(3)
    expect(state.focusWorkspace).toHaveBeenCalledTimes(3)
    expect(state.changedEvents).toHaveLength(0)

    // Matching dsh://auth focuses once and delivers the code.
    state.app.emit('second-instance', {}, ['tp-cowork', '--flag', `dsh://auth/?code=${VALID_CODE_B}`])
    expect(state.showWorkspace).toHaveBeenCalledTimes(4)
    expect(state.focusWorkspace).toHaveBeenCalledTimes(4)
    await vi.waitFor(() => { expect(state.changedEvents).toHaveLength(1) })
    expect(state.changedEvents[0]).toEqual({
      status: 'signed_in', phase: 'idle', user: { id: 'ok', username: VALID_CODE_B },
    })
  })

  it.each(['win32', 'linux'] as const)('buffers %s cold-start process.argv auth code until Host is ready', async (platform) => {
    const appPath = await createPluginApp(`export function createDesktopTpcoworkHub(options) {
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return {
        state, start: state, cancel: state, signOut: state,
        handleProtocolAuth: async (code) => {
          const next = { status: 'signed_in', phase: 'idle', user: { id: options.hostUrl() ?? 'missing', username: code } };
          options.changed(next);
          return next;
        },
        dispose: async () => {},
      };
    }`)
    resetHarness(appPath)
    vi.stubGlobal('process', { ...process, platform, resourcesPath: '/desktop-test-resources', argv: ['tp-cowork', `dsh://auth?code=${VALID_CODE_A}`] })
    const hostGate = Promise.withResolvers<undefined>()
    state.hostReady = hostGate.promise

    await import('../src/main.ts')
    await state.hostStarted.promise
    expect(state.changedEvents).toHaveLength(0)

    hostGate.resolve(undefined)
    await vi.waitFor(() => { expect(state.changedEvents).toHaveLength(1) })
    expect(state.changedEvents[0]).toEqual({
      status: 'signed_in',
      phase: 'idle',
      user: { id: 'http://127.0.0.1:3080/?token=test', username: VALID_CODE_A },
    })
  })

  it('focuses the window and skips without error when an older plugin lacks handleProtocolAuth', async () => {
    const appPath = await createPluginApp(`export function createDesktopTpcoworkHub(options) {
      options.changed({ status: 'signed_out', phase: 'idle' });
      const state = async () => ({ status: 'signed_out', phase: 'idle' });
      return { state, start: state, cancel: state, signOut: state, dispose: async () => {} };
    }`)
    resetHarness(appPath)
    vi.stubGlobal('process', { ...process, platform: 'darwin', resourcesPath: '/desktop-test-resources', argv: ['TP Cowork'] })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await import('../src/main.ts')
    await vi.waitFor(() => { expect(state.showWorkspace).toHaveBeenCalledOnce() })
    state.showWorkspace.mockClear()
    state.focusWorkspace.mockClear()

    state.app.emit('open-url', { preventDefault: vi.fn() }, `dsh://auth?code=${VALID_CODE_A}`)
    await vi.waitFor(() => { expect(state.changedEvents).toHaveLength(1) })
    expect(state.showWorkspace).toHaveBeenCalledOnce()
    expect(state.focusWorkspace).toHaveBeenCalledOnce()
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('quits a second process immediately without registering open-url or running startup auth', async () => {
    const appPath = await createPluginApp(`export function createDesktopTpcoworkHub() {
      throw new Error('must not load in secondary process');
    }`)
    resetHarness(appPath)
    state.ownsInstance = false
    vi.stubGlobal('process', { ...process, platform: 'win32', resourcesPath: '/desktop-test-resources', argv: ['tp-cowork', `dsh://auth?code=${VALID_CODE_A}`] })

    await import('../src/main.ts')
    expect(state.quit).toHaveBeenCalledOnce()
    expect(state.app.listenerCount('open-url')).toBe(0)
    expect(state.showWorkspace).not.toHaveBeenCalled()
  })

  it('declares dsh protocol forwarding in macOS and Linux packaging configurations', async () => {
    const macConfig = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.product',
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_PRODUCT_NAME: 'TP Cowork',
    }, 'darwin', 'arm64')
    expect(macConfig.protocols).toEqual([{ name: 'TP Cowork', schemes: ['dsh'] }])

    const linuxConfig = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.product',
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_STANDALONE: '1',
      DSH_DESKTOP_PRODUCT_CONFIG: '/product/desktop-product.json',
      DSH_DESKTOP_PRODUCT_NAME: 'TP Cowork',
      DSH_DESKTOP_ARTIFACT_PREFIX: 'tp-cowork',
    }, 'linux', 'x64')
    expect(linuxConfig.protocols).toEqual([{ name: 'TP Cowork', schemes: ['dsh'] }])

    const require = createRequire(import.meta.url)
    const { LinuxTargetHelper } = require('app-builder-lib/out/targets/LinuxTargetHelper.js') as {
      LinuxTargetHelper: new (packager: object) => { computeDesktopEntry(options: object): Promise<string> }
    }
    const helper = new LinuxTargetHelper({
      config: linuxConfig,
      platformSpecificBuildOptions: linuxConfig.linux,
      appInfo: { productName: linuxConfig.productName, sanitizedProductName: 'tp-cowork', description: 'TP Cowork' },
      info: { metadata: linuxConfig.extraMetadata },
      executableName: linuxConfig.linux.executableName,
      fileAssociations: [],
    })
    const desktopEntry = await helper.computeDesktopEntry(linuxConfig.linux)
    expect(desktopEntry).toContain('Exec=/opt/tp-cowork/tp-cowork %U')
    expect(desktopEntry).toContain('MimeType=x-scheme-handler/dsh;')
  })
})
