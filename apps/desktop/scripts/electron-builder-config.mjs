import { officePackageDirectories } from '../../../scripts/libreoffice-packages.mjs'
import { X509Certificate } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  resolveDesktopAppId,
  resolveMacOSNotarizationEnvironment,
  resolveMacOSSigningEnvironment,
} from './desktop-release-environment.mjs'
import { notarizeMacOSDiskImageArtifact } from './notarize-macos-disk-images.mjs'
import { verifyMacOSDiskImageSignature, verifyMacOSSignatureAfterSign } from './verify-macos-signature.mjs'
import {
  createWindowsTokenSigner,
  installWindowsNsisBootstrapSigner,
  resolveWindowsUpdatePublisher,
} from './windows-sign.mjs'
import { resolveDesktopAutoUpdateConfig, resolveDesktopUpdateChannel } from './desktop-auto-update-environment.mjs'
import { resolveDesktopBuildCommit } from './desktop-build-commit.mjs'
import { resolveDesktopBuildVersion, resolveDesktopProductVersion } from './desktop-build-version.mjs'
import { resolveDesktopPolicyEnvironment } from './desktop-policy-environment.mjs'
import { desktopArtifactOutput, desktopTargetBuildPaths, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import { preserveWindowsRuntimeSignature, signWindowsCode } from './windows-runtime-signature.mjs'
import { prepareWindowsAsarUnpack, verifyWindowsAsarUnpack } from './windows-asar-unpack.mjs'
import { recordPackagingEvent } from './packaging-run.mjs'
import {
  resolveMacOSAppUpdateFeed,
  verifyMacOSAppUpdateConfig,
  writeMacOSAppUpdateConfig,
} from './macos-app-update-config.mjs'

/** Product branding writes the Linux icon set here (16x16.png … 512x512.png). */
const linuxIcons = fileURLToPath(new URL('../resources/linux-icons', import.meta.url))

/**
 * Create electron-builder configuration from one release environment.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @param {NodeJS.Platform} hostPlatform - Build-host platform used when no explicit target is present.
 * @param {string} hostArch - Build-host architecture used when no explicit target is present.
 * @param {string | undefined} preparedRuntime - Verified private dsh tree for installed-update qualification; ordinary releases use the target tree.
 * @param {string | undefined} preparedRuntimeVersion - Version that private tree declares, which qualification rewrites away from the product version.
 * @returns {object} electron-builder configuration.
 */
/**
 * Disk-image window layout around an optional branded background (resources/dmg-background.png, with @2x).
 * @returns dmg options; empty without the background, keeping electron-builder's default window.
 */
function diskImageLayout() {
  const background = fileURLToPath(new URL('../resources/dmg-background.png', import.meta.url))
  if (!existsSync(background)) return {}
  return {
    background,
    iconSize: 96,
    window: { width: 540, height: 380 },
    contents: [
      { x: 140, y: 214 },
      { x: 400, y: 214, type: 'link', path: '/Applications' },
    ],
  }
}

/**
 * Resolve an explicit generic update feed URL (for example SkillHub hosting) without COS/EV constraints.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @param {string} buildVersion - Effective packaged build version.
 * @returns {{ publicUrl: string, channel: 'nightly' | 'latest' }} Generic feed settings.
 */
function resolveCustomDesktopUpdateConfig(env, buildVersion) {
  const raw = env.DSH_DESKTOP_UPDATE_URL?.trim()
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('desktop auto-update: DSH_DESKTOP_UPDATE_URL must be a valid HTTP or HTTPS URL')
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('desktop auto-update: DSH_DESKTOP_UPDATE_URL must be a plain HTTP or HTTPS URL without credentials, query, or fragment')
  }
  const channel = env.DSH_DESKTOP_UPDATE_CHANNEL
    ? resolveDesktopUpdateChannel(env)
    : (buildVersion.includes('-') ? 'nightly' : 'latest')
  return {
    publicUrl: parsed.href.replace(/\/+$/u, ''),
    channel,
  }
}

export function createElectronBuilderConfig(
  env = process.env,
  hostPlatform = process.platform,
  hostArch = process.arch,
  preparedRuntime = undefined,
  preparedRuntimeVersion = undefined,
) {
  const appId = resolveDesktopAppId(env)
  const targetPlatform = env.DSH_DESKTOP_TARGET_PLATFORM
  const resolvedPlatform = targetPlatform ?? hostPlatform
  const resolvedArch = env.DSH_DESKTOP_TARGET_ARCH ?? hostArch
  if (env.DSH_DESKTOP_UNSIGNED !== undefined && !['0', '1'].includes(env.DSH_DESKTOP_UNSIGNED)) {
    throw new Error('desktop package: DSH_DESKTOP_UNSIGNED must be 0 or 1')
  }
  const unsigned = env.DSH_DESKTOP_UNSIGNED === '1'
  const skipNotarization = env.DSH_DESKTOP_MACOS_SKIP_NOTARIZATION === '1'
  if (env.DSH_DESKTOP_MACOS_SKIP_NOTARIZATION !== undefined && !['0', '1'].includes(env.DSH_DESKTOP_MACOS_SKIP_NOTARIZATION)) {
    throw new Error('desktop package: DSH_DESKTOP_MACOS_SKIP_NOTARIZATION must be 0 or 1')
  }
  if (skipNotarization && (unsigned || resolvedPlatform !== 'darwin')) throw new Error('Skipping notarization requires a signed macOS build')
  const packagesMacOS = targetPlatform === 'darwin' || (targetPlatform === undefined && hostPlatform === 'darwin')
  const packagesWindows = resolvedPlatform === 'win32'
  const standalone = env.DSH_DESKTOP_STANDALONE === '1'
  if (standalone && ((!packagesWindows && resolvedPlatform !== 'linux') || !unsigned || !env.DSH_DESKTOP_PRODUCT_CONFIG)) {
    throw new Error('desktop package: standalone mode requires an unsigned Windows or Linux product')
  }
  if (resolvedPlatform === 'linux' && !standalone) {
    throw new Error('desktop package: Linux requires standalone unsigned product packaging')
  }
  const policy = standalone || (packagesMacOS && unsigned) ? undefined : resolveDesktopPolicyEnvironment(env)
  const macOSSigning = packagesMacOS && !unsigned ? resolveMacOSSigningEnvironment(env) : undefined
  if (packagesMacOS && !unsigned && !skipNotarization) resolveMacOSNotarizationEnvironment(env)
  const buildPaths = desktopTargetBuildPaths(resolveDesktopBuildTarget(env, hostPlatform, hostArch))
  const output = desktopArtifactOutput(buildPaths, { unsigned, skipNotarization })
  let primaryRuntimeDestination
  let dshDestination
  let windowsCode = []
  const unpack = ['**/*.{node,dylib,dll,so,exe}', '**/*.so.*', '**/spawn-helper', '**/@vscode/ripgrep-*/bin/rg',
    '**/runtime/python/**/*',
    `**/node_modules/@deepseek-ai/libreoffice-kit-${resolvedPlatform}-${resolvedArch}/**/*`]
  const windowsSigner = packagesWindows && !unsigned
    ? createWindowsTokenSigner({
        certificateFile: env.DSH_DESKTOP_WINDOWS_CER_FILE,
        signTool: env.DSH_DESKTOP_WINDOWS_SIGNTOOL,
        tokenPin: env.DSH_DESKTOP_WINDOWS_TOKEN_PIN,
        keyContainer: env.DSH_DESKTOP_WINDOWS_KEY_CONTAINER,
        preserveSignature: async path => {
          for (const [sourceRoot, destinationRoot] of [[join(buildPaths.runtime, 'primary-runtime'), primaryRuntimeDestination], [buildPaths.dsh, dshDestination]]) {
            if (destinationRoot !== undefined && await preserveWindowsRuntimeSignature(path, {
              sourceRoot, destinationRoot, runDirectory: env.DSH_DESKTOP_PACKAGING_RUN_DIR,
            })) return true
          }
          return false
        },
      })
    : undefined
  if (windowsSigner !== undefined) {
    installWindowsNsisBootstrapSigner({ sign: windowsSigner })
  }
  if (preparedRuntime !== undefined) buildPaths.dsh = preparedRuntime
  // electron-builder merges extraMetadata into the packaged manifest, so a build version here reaches
  // the artifact names, the update feed, and the installed app.getVersion() the updater compares against.
  const runtimeVersion = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version
  const productVersion = resolveDesktopProductVersion(env, runtimeVersion)
  const buildVersion = resolveDesktopBuildVersion(env, productVersion)
  const update = env.DSH_DESKTOP_UPDATE_URL?.trim()
    ? resolveCustomDesktopUpdateConfig(env, buildVersion)
    : (unsigned ? undefined : resolveDesktopAutoUpdateConfig(env, resolvedPlatform, resolvedArch))
  if (update?.channel === 'latest' && buildVersion.includes('-')) throw new Error('desktop package: latest requires a stable version')
  const packaged = resolveDesktopBuildCommit(env)
  const productName = env.DSH_DESKTOP_PRODUCT_NAME ?? 'TP Cowork'
  const artifactPrefix = env.DSH_DESKTOP_ARTIFACT_PREFIX ?? 'deepseek-harness'
  // The name people see in the Linux application menu; the product name also names the data folder, so a variant
  // can show a shorter name without moving its users' data.
  const displayName = env.DSH_DESKTOP_DISPLAY_NAME ?? productName
  if (!displayName.trim() || /[\x00-\x1f]/u.test(displayName)) throw new Error('desktop package: invalid display name')
  if (!productName.trim() || /[\x00-\x1f<>:"/\\|?*]/u.test(productName) || !/^[a-z0-9][a-z0-9-]*$/u.test(artifactPrefix)) {
    throw new Error('desktop package: invalid product name or artifact prefix')
  }
  return {
    appId,
    protocols: [{ name: productName, schemes: ['dsh'] }],
    extraMetadata: {
      ...(env.DSH_DESKTOP_PRODUCT_NAME === undefined ? {} : { productName }),
      dshDesktopAppId: appId,
      // Electron derives Linux WM_CLASS and Wayland app_id from desktopName; align it with the installed .desktop file.
      ...(resolvedPlatform === 'linux' ? { desktopName: `${artifactPrefix}.desktop` } : {}),
      // deb and rpm record a project homepage; without one electron-builder falls back to the GitHub remote.
      ...(env.DSH_DESKTOP_HOMEPAGE === undefined ? {} : { homepage: env.DSH_DESKTOP_HOMEPAGE }),
      dshDesktopUpdateChannel: update?.channel ?? 'nightly',
      ...(policy === undefined ? {} : { dshMandatoryUpdatePolicy: policy }),
      ...buildVersion === runtimeVersion ? {} : { version: buildVersion },
      ...packaged === undefined ? {} : { dshBuildCommit: packaged.commit, dshBuildDirty: packaged.dirty },
    },
    productName,
    // Unsigned builds carry their own suffix so a shared file can never pass for a release artifact.
    artifactName: `${artifactPrefix}-\${version}-\${os}-\${arch}${output.suffix}.\${ext}`,
    directories: { output: output.directory },
    asar: true,
    electronDist: buildPaths.electron,
    electronFuses: { runAsNode: true },
    // A falsy result tells electron-builder to omit its production node_modules collection.
    beforeBuild: async () => true,
    files: [
      'lib/main.js',
      'lib/welcome/**/*',
      'lib/preload-app.cjs',
      'lib/preload-mandatory.cjs',
      'lib/preload-platform-account.cjs',
      'lib/preload-update-dialog.cjs',
      'lib/preload-welcome.cjs',
      'lib/tpcowork-browser/**/*',
      'lib/tpcoworkhub/**/*',
      'renderer/**/*',
      'package.json',
      '!node_modules/**/*.{js,cjs,mjs,ts,cts,mts,css}.map',
      '!node_modules/**/*.tsbuildinfo',
      { from: buildPaths.dsh, to: 'dsh', filter: ['**/*'] },
      // electron-builder excludes a source directory's root node_modules.
      { from: join(buildPaths.dsh, 'node_modules'), to: 'dsh/node_modules', filter: ['**/*'] },
    ],
    asarUnpack: unpack,
    extraResources: [
      { from: buildPaths.runtime, to: 'runtime' },
      { from: env.DSH_DESKTOP_PRODUCT_ICON ?? fileURLToPath(new URL('../resources/icon-windows.png', import.meta.url)), to: 'icon.png' },
      // Windows tray bitmaps; macOS keeps the Dock and ships no menu bar icon.
      ...(packagesWindows ? [{ from: fileURLToPath(new URL('../resources/tray-windows.ico', import.meta.url)), to: 'tray.ico' }] : []),
    ],
    mac: {
      icon: fileURLToPath(new URL('../resources/icon-macos.png', import.meta.url)),
      category: 'public.app-category.developer-tools',
      // macOS matches the application locale against this bundle, not Electron Framework resources.
      extendInfo: { CFBundleLocalizations: ['en', 'zh_CN'] },
      // Ad-hoc signing keeps the modified Electron executable runnable without a Developer ID.
      identity: unsigned ? '-' : macOSSigning?.signingIdentity,
      forceCodeSigning: !unsigned,
      hardenedRuntime: true,
      extendInfo: { NSMicrophoneUsageDescription: `${productName} uses your microphone to transcribe speech into message drafts.` },
      entitlements: fileURLToPath(new URL('./macos-entitlements.plist', import.meta.url)),
      entitlementsInherit: fileURLToPath(new URL('./macos-entitlements.plist', import.meta.url)),
      // Prepared runtime files retain their signatures; PAK resources are sealed by their enclosing bundle.
      signIgnore: ['/Contents/Resources/app\\.asar\\.unpacked/dsh(?:/|$)', '/Contents/Resources/runtime/primary-runtime(?:/|$)', '\\.pak$'],
      notarize: !unsigned && !skipNotarization,
      target: unsigned ? ['dmg'] : ['dmg', 'zip'],
    },
    dmg: {
      format: 'ULMO',
      sign: !unsigned,
      writeUpdateInfo: false,
      ...diskImageLayout(),
    },
    beforePack: async context => {
      const office = await officePackageDirectories(buildPaths.dsh, { platform: resolvedPlatform, arch: resolvedArch })
      const patterns = office.map(directory => `**/${relative(buildPaths.dsh, directory).split(sep).join('/')}/**/*`)
      const existing = context.packager.config.asarUnpack ?? []
      context.packager.config.asarUnpack = [...(typeof existing === 'string' ? [existing] : existing), ...patterns]
      if (packagesWindows) windowsCode = await prepareWindowsAsarUnpack(context, buildPaths.dsh)
      if (windowsSigner !== undefined) {
        primaryRuntimeDestination = join(context.appOutDir, 'resources', 'runtime', 'primary-runtime')
        dshDestination = join(context.appOutDir, 'resources', 'app.asar.unpacked', 'dsh')
      }
      if (policy === undefined) return
      const { resolveDesktopPolicyConfig } = await import('../lib/types/mandatory-update-policy.js')
      resolveDesktopPolicyConfig(policy)
    },
    afterPack: async context => {
      const { verifyDesktopRuntime } = await import('../lib/types/runtime-tree.js')
      const resourcesDir = context.packager.getResourcesDir(context.appOutDir)
      if (resolvedPlatform === 'darwin' && update !== undefined) {
        await writeMacOSAppUpdateConfig(resourcesDir, resolveMacOSAppUpdateFeed(context.packager.config.publish),
          context.packager.appInfo.updaterCacheDirName)
      }
      // The bundled runtime declares whichever version prepared it: the product version for an ordinary
      // release, and a rewritten one for installed-update qualification.
      await verifyDesktopRuntime(buildPaths.dsh,
        preparedRuntimeVersion ?? runtimeVersion, { platform: resolvedPlatform, arch: resolvedArch })
      // Unsigned Windows builds skip electron-builder's afterSign hook.
      if (packagesWindows && unsigned) await verifyWindowsAsarUnpack(buildPaths.dsh, resourcesDir, windowsCode)
    },
    afterSign: async context => {
      if (windowsSigner !== undefined) {
        await signWindowsCode(context.appOutDir, {
          thumbprint: new X509Certificate(await readFile(env.DSH_DESKTOP_WINDOWS_CER_FILE)).fingerprint.replaceAll(':', ''),
          sign: windowsSigner,
          record: event => recordPackagingEvent(env.DSH_DESKTOP_PACKAGING_RUN_DIR, event),
        })
        await verifyWindowsAsarUnpack(buildPaths.dsh, context.packager.getResourcesDir(context.appOutDir), windowsCode)
      }
      if (context.electronPlatformName !== 'darwin' || unsigned) return
      const appPath = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
      if (update !== undefined) {
        await verifyMacOSAppUpdateConfig(appPath, resolveMacOSAppUpdateFeed(context.packager.config.publish),
          context.packager.appInfo.updaterCacheDirName)
      }
      verifyMacOSSignatureAfterSign(context, macOSSigning ?? resolveMacOSSigningEnvironment(env))
    },
    artifactBuildCompleted: artifact => {
      if (unsigned || !artifact.file.endsWith('.dmg')) return
      if (skipNotarization) {
        verifyMacOSDiskImageSignature(artifact.file, macOSSigning ?? resolveMacOSSigningEnvironment(env))
        return
      }
      return notarizeMacOSDiskImageArtifact(
        artifact,
        env,
        macOSSigning ?? resolveMacOSSigningEnvironment(env),
      )
    },
    win: {
      icon: fileURLToPath(new URL('../resources/icon-windows.ico', import.meta.url)),
      forceCodeSigning: !unsigned,
      signtoolOptions: {
        sign: windowsSigner,
        publisherName: windowsSigner === undefined ? undefined : resolveWindowsUpdatePublisher(env.DSH_DESKTOP_WINDOWS_CER_FILE),
        signingHashAlgorithms: ['sha256'],
      },
      target: ['nsis'],
    },
    linux: {
      category: 'Development',
      target: ['AppImage', 'deb', 'rpm'],
      // A directory of NxN.png renditions installs one hicolor icon per standard size; a lone 1024px PNG lands in a
      // size Kylin's icon theme never looks up, leaving the menu entry without an icon.
      icon: existsSync(linuxIcons) ? linuxIcons : fileURLToPath(new URL('../resources/icon-macos.png', import.meta.url)),
      // A stable lowercase name keeps Exec, Icon, StartupWMClass, desktopName and the hicolor icon aligned;
      // Electron 43+ derives WM_CLASS and Wayland app_id from package.json desktopName rather than productName.
      executableName: artifactPrefix,
      syncDesktopName: true,
      synopsis: displayName,
      maintainer: env.DSH_DESKTOP_LINUX_MAINTAINER ?? productName,
      desktop: { entry: { Name: displayName, StartupWMClass: artifactPrefix } },
    },
    // The stock scripts plus a desktop shortcut for each user, which Kylin users expect after installing a package.
    deb: { packageName: artifactPrefix,
      afterInstall: fileURLToPath(new URL('./linux-after-install.sh', import.meta.url)),
      afterRemove: fileURLToPath(new URL('./linux-after-remove.sh', import.meta.url)) },
    // Electron needs libgbm and ALSA, which the builder's default RPM requirements omit.
    rpm: { packageName: artifactPrefix, fpm: ['-d', 'mesa-libgbm', '-d', 'alsa-lib'] },
    // The stock electron-builder assisted installer, as nanobot-gui ships it: the user chooses who to install for
    // and where, the default is the per-user %LOCALAPPDATA%\Programs folder, and "all users" asks Windows for
    // administrator rights. Intranet machines rejected every stricter custom path policy.
    nsis: {
      include: fileURLToPath(new URL('./installer.nsh', import.meta.url)),
      oneClick: false,
      allowToChangeInstallationDirectory: true,
      installerLanguages: ['en_US', 'zh_CN'],
      differentialPackage: true,
    },
    detectUpdateChannel: false,
    publish: update === undefined ? null : [{ provider: 'generic', url: update.publicUrl, channel: update.channel }],
  }
}
