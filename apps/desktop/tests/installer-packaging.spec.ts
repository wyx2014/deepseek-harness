import { tmpdir } from 'node:os'
import { existsSync, readFileSync } from 'node:fs'
import { Arch, Platform } from 'electron-builder'
import { Packager } from 'app-builder-lib'
import { describe, expect, it, vi } from 'vitest'

const { execute } = vi.hoisted(() => ({ execute: vi.fn(async () => undefined) }))
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) }
})

describe('installer preparation preserves application dependencies', () => {
  it('standalone Windows products omit update configuration and reject signed use', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const env = { DSH_DESKTOP_APP_ID: 'com.example.product', DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_STANDALONE: '1', DSH_DESKTOP_PRODUCT_CONFIG: '/product/desktop-product.json' }
    const config = createElectronBuilderConfig(env, 'win32', 'x64')
    expect(config.extraMetadata).not.toHaveProperty('dshMandatoryUpdatePolicy')
    expect(config.publish).toBeNull()
    expect(config.win.forceCodeSigning).toBe(false)
    expect(() => createElectronBuilderConfig({ ...env, DSH_DESKTOP_UNSIGNED: '0' }, 'win32', 'x64')).toThrow(/unsigned Windows or Linux product/u)
  })
  it('writes extraMetadata.version from DSH_DESKTOP_PRODUCT_VERSION and extends build versions from it', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const base = {
      DSH_DESKTOP_APP_ID: 'com.example.product',
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_STANDALONE: '1',
      DSH_DESKTOP_PRODUCT_CONFIG: '/product/desktop-product.json',
      DSH_DESKTOP_PRODUCT_VERSION: '0.1.0-rc.68',
    }
    const winRelease = createElectronBuilderConfig(base, 'win32', 'x64')
    expect(winRelease.extraMetadata.version).toBe('0.1.0-rc.68')
    const linuxAuto = createElectronBuilderConfig({ ...base, DSH_DESKTOP_BUILD_VERSION: '0.1.0-rc.68.20261129.1.1' }, 'linux', 'x64')
    expect(linuxAuto.extraMetadata.version).toBe('0.1.0-rc.68.20261129.1.1')
  })
  it('builds standalone Linux without a policy service and keeps product Python outside ASAR', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const env = { DSH_DESKTOP_APP_ID: 'com.example.product', DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_STANDALONE: '1', DSH_DESKTOP_PRODUCT_CONFIG: '/product/desktop-product.json',
      DSH_DESKTOP_PRODUCT_NAME: 'Example Cowork', DSH_DESKTOP_ARTIFACT_PREFIX: 'example-cowork' }
    const config = createElectronBuilderConfig(env, 'linux', 'x64')
    expect(config.extraMetadata).not.toHaveProperty('dshMandatoryUpdatePolicy')
    expect(config.publish).toBeNull()
    expect(config.electronDist).toMatch(/targets[/\\]linux-x64[/\\]electron$/u)
    expect(config.linux.executableName).toBe('example-cowork')
    expect(config.asarUnpack).toContain('**/runtime/python/**/*')
    expect(() => createElectronBuilderConfig({ ...env, DSH_DESKTOP_STANDALONE: '0' }, 'linux', 'x64')).toThrow(/Linux requires standalone/u)
  })
  it('lays out a branded disk image and names Linux packages after the product', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.example.product', DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_PRODUCT_NAME: 'Example Cowork', DSH_DESKTOP_ARTIFACT_PREFIX: 'example-cowork',
      DSH_DESKTOP_HOMEPAGE: 'https://example.com/cowork' }, 'darwin', 'arm64')
    // The background is product artwork; without it the builder keeps its default window.
    if (existsSync(new URL('../resources/dmg-background.png', import.meta.url))) {
      expect(config.dmg).toMatchObject({ iconSize: 96, window: { width: 540, height: 380 },
        contents: [{ x: 140, y: 214 }, { x: 400, y: 214, type: 'link', path: '/Applications' }] })
      expect(config.dmg.background).toMatch(/dmg-background\.png$/u)
    } else {
      expect(config.dmg).not.toHaveProperty('background')
    }
    expect(config.extraMetadata.homepage).toBe('https://example.com/cowork')
    expect(config.linux).toMatchObject({ target: ['AppImage', 'deb', 'rpm'], executableName: 'example-cowork',
      syncDesktopName: true, maintainer: 'Example Cowork',
      desktop: { entry: { Name: 'Example Cowork', StartupWMClass: 'example-cowork' } } })
    // Product branding supplies a per-size icon directory; an unbranded checkout falls back to the single PNG.
    if (existsSync(new URL('../resources/linux-icons', import.meta.url))) expect(config.linux.icon).toMatch(/linux-icons$/u)
    else expect(readFileSync(config.linux.icon)).toEqual(readFileSync(new URL('../resources/icon-macos.png', import.meta.url)))
    expect(config.deb).toMatchObject({ packageName: 'example-cowork' })
    expect(config.deb.afterInstall).toMatch(/linux-after-install\.sh$/u)
    expect(config.deb.afterRemove).toMatch(/linux-after-remove\.sh$/u)
    expect(config.rpm).toEqual({ packageName: 'example-cowork', fpm: ['-d', 'mesa-libgbm', '-d', 'alsa-lib'] })
  }, 30_000)
  it('shows a Linux display name in the menu while aligning desktopName and StartupWMClass with the executable', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const env = { DSH_DESKTOP_APP_ID: 'com.example.product', DSH_DESKTOP_UNSIGNED: '1', DSH_DESKTOP_STANDALONE: '1',
      DSH_DESKTOP_PRODUCT_CONFIG: '/product/desktop-product.json', DSH_DESKTOP_PRODUCT_NAME: 'Example Cowork Linux',
      DSH_DESKTOP_ARTIFACT_PREFIX: 'example-cowork-linux', DSH_DESKTOP_DISPLAY_NAME: 'Example Cowork' }
    const config = createElectronBuilderConfig(env, 'linux', 'x64')
    expect(config.productName).toBe('Example Cowork Linux')
    expect(config.extraMetadata.desktopName).toBe('example-cowork-linux.desktop')
    expect(config.linux.syncDesktopName).toBe(true)
    expect(config.linux.desktop.entry).toEqual({ Name: 'Example Cowork', StartupWMClass: 'example-cowork-linux' })
    expect(() => createElectronBuilderConfig({ ...env, DSH_DESKTOP_DISPLAY_NAME: ' ' }, 'linux', 'x64')).toThrow(/display name/u)
  })
  it.each(['linux-after-install.sh', 'linux-after-remove.sh'])('%s uses only macros electron-builder defines and parses as bash', async (name) => {
    const { execFileSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    const template = readFileSync(new URL(`../scripts/${name}`, import.meta.url), 'utf8')
    // electron-builder throws on an unknown ${name} macro; these are the ones its DEB scripts receive.
    const macros = [...template.matchAll(/\$\{([a-zA-Z]+)\}/gu)].map(match => match[1])
    expect(new Set(macros)).toEqual(new Set(['executable', 'sanitizedProductName']))
    const script = template.replaceAll('${executable}', 'example-cowork').replaceAll('${sanitizedProductName}', 'Example Cowork')
    expect(() => execFileSync('bash', ['-n'], { input: script })).not.toThrow()
    if (name === 'linux-after-remove.sh') expect(script).toMatch(/"\$1" = remove/u)
    else expect(script).toContain('runuser -u "$user" -- install -m 755 "$DESKTOP_ENTRY" "$desktop/example-cowork.desktop"')
  })
  it.each(['win32', 'darwin'] as const)('rejects a missing production policy before signing on %s', async (platform) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    expect(() => createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://test.example.com',
    }, platform, 'x64')).toThrow('DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN')
  })
  it.each(['win32', 'darwin'] as const)('keeps electron-builder responsible for node_modules on %s', async (platform) => {
    execute.mockClear()
    const env = {
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: platform,
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: platform === 'win32' ? '1' : '0',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
      DOWNLOAD_TEST_ORIGIN: 'https://desktop-updates.example.com', DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
    }
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    try {
      const { createElectronBuilderConfig } = await import('../electron-builder.config.mjs')
      const config = createElectronBuilderConfig(env, platform, 'x64')
      const aboutIcon = config.extraResources.find(resource => resource.to === 'icon.png')
      expect(aboutIcon).toBeDefined()
      expect(readFileSync(aboutIcon!.from)).toEqual(readFileSync(new URL('../resources/icon-windows.png', import.meta.url)))
      // Only the Windows package carries the tray bitmaps; macOS keeps the Dock.
      const trayIcon = config.extraResources.find(resource => resource.to === 'tray.ico')
      if (platform === 'win32') {
        expect(readFileSync(trayIcon!.from)).toEqual(readFileSync(new URL('../resources/tray-windows.ico', import.meta.url)))
      } else {
        expect(trayIcon).toBeUndefined()
      }
      const packager = new Packager({ projectDir: tmpdir() })
      // A foreign source-build target avoids rebuilding modules; the real dependency ownership decision still runs.
      Object.defineProperties(packager, {
        config: { value: { beforeBuild: config.beforeBuild, buildDependenciesFromSource: true } },
        framework: { value: { isNpmRebuildRequired: true, version: '42.0.0' } },
        appInfo: { value: { type: 'module' } },
      })
      vi.spyOn(packager, 'getWorkspaceRoot').mockResolvedValue(tmpdir())
      await packager.installAppDependencies(process.platform === 'win32' ? Platform.LINUX : Platform.WINDOWS, Arch.x64)
      expect(packager.areNodeModulesHandledExternally).toBe(false)
      expect(execute).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
    }
  })

  it('names unsigned Windows artifacts so they cannot pass for release builds', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
    }, 'win32', 'x64')
    expect(config.artifactName).toBe('deepseek-harness-${version}-${os}-${arch}-unsigned.${ext}')
  })

  it('uses product branding and keeps standalone Python libraries outside ASAR', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const environment = {
      DSH_DESKTOP_APP_ID: 'com.example.product',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: 'win32', DSH_DESKTOP_TARGET_ARCH: 'x64', DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_PRODUCT_NAME: 'Example Product', DSH_DESKTOP_ARTIFACT_PREFIX: 'example-product', DSH_DESKTOP_PRODUCT_ICON: '/product/icon.png',
    }
    const config = createElectronBuilderConfig(environment, 'win32', 'x64')
    expect(config.productName).toBe('Example Product')
    expect(config.mac.extendInfo.NSMicrophoneUsageDescription).toBe('Example Product uses your microphone to transcribe speech into message drafts.')
    expect(config.extraMetadata.productName).toBe('Example Product')
    expect(config.appId).toBe('com.example.product')
    expect(config.artifactName).toBe('example-product-${version}-${os}-${arch}-unsigned.${ext}')
    expect(config.win.icon).toBe('/product/icon.png')
    expect(config.asarUnpack).toContain('**/runtime/python/**/*')
    expect(() => createElectronBuilderConfig({ ...environment, DSH_DESKTOP_ARTIFACT_PREFIX: '../outside' }, 'win32', 'x64')).toThrow(/invalid product/u)
  })

  it('packages every preload entry point the shell loads', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const sourceDirectory = new URL('../src/', import.meta.url)
    const referenced = new Set<string>()
    for (const entry of readdirSync(sourceDirectory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      for (const match of readFileSync(new URL(entry.name, sourceDirectory), 'utf8').matchAll(/preload-[a-z-]+\.cjs/gu)) referenced.add(match[0])
    }
    expect(referenced.size).toBeGreaterThan(0)
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://harness-test.deepseek.com',
      DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
    }, 'darwin', 'arm64')
    const packaged = new Set(config.files.filter((entry): entry is string => typeof entry === 'string'))
    expect(packaged.has('lib/tpcowork-browser/**/*')).toBe(true)
    expect(packaged.has('lib/tpcoworkhub/**/*')).toBe(true)
    for (const name of referenced) expect(packaged.has(`lib/${name}`)).toBe(true)
  })
})
