/** Linux DEB update checker and downloader backed by generic YAML feeds (for example SkillHub). */

import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createWriteStream, existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { gt, valid } from 'semver'
import type { ProgressInfo, UpdateCheckResult, UpdateInfo } from 'electron-updater'
import type { DesktopUpdateChannel } from './update-channel.ts'

/** Parsed Linux DEB update manifest fields from `<channel>-linux.yml`. */
export interface LinuxDebManifest {
  readonly version: string
  readonly path: string
  readonly sha512: string
}

/**
 * Parse the top-level `version`, `path`, and `sha512` fields from an electron-builder Linux YAML manifest.
 * @param yaml - Raw UTF-8 YAML document returned by the generic update server.
 * @returns Validated manifest fields required to check, download, and verify a DEB package.
 */
export function parseLinuxDebManifest(yaml: string): LinuxDebManifest {
  const fields: Record<string, string> = {}
  for (const rawLine of yaml.split(/\r?\n/u)) {
    const match = /^(version|path|sha512):\s*(.+?)\s*$/u.exec(rawLine)
    if (match === null) continue
    const key = match[1]
    const rawValue = match[2]
    if (key === undefined || rawValue === undefined) continue
    const value = rawValue.replace(/^['"]|['"]$/gu, '')
    if (!(key in fields)) fields[key] = value
  }
  const version = fields.version ?? ''
  const path = fields.path ?? ''
  const sha512 = fields.sha512 ?? ''
  if (valid(version) === null) throw new Error('desktop update: Linux manifest version is invalid')
  if (!path || path.includes('/') || path.includes('\\') || path.includes('..') || !path.endsWith('.deb')) {
    throw new Error('desktop update: Linux manifest path must be a plain .deb filename')
  }
  if (!sha512) throw new Error('desktop update: Linux manifest sha512 is missing')
  return { version, path, sha512 }
}

/**
 * Read a generic `url` from a packaged `app-update.yml` file when no runtime override is provided.
 * @param configPath - Absolute path to `resources/app-update.yml`.
 * @returns Trimmed feed URL without trailing slashes, or `undefined` when absent.
 */
export function readPackagedFeedUrl(configPath: string): string | undefined {
  if (!existsSync(configPath)) return undefined
  const content = readFileSync(configPath, 'utf8')
  const match = /^url:\s*(.+?)\s*$/mu.exec(content)
  if (match === null || match[1] === undefined) return undefined
  const value = match[1].replace(/^['"]|['"]$/gu, '').replace(/\/+$/u, '')
  return value || undefined
}

/** Minimal `AppUpdater`-compatible coordinator backend for Linux `.deb` installations. */
export class LinuxDebUpdater extends EventEmitter {
  autoDownload = false
  autoInstallOnAppQuit = false
  allowPrerelease = false
  allowDowngrade = false
  channel: DesktopUpdateChannel = 'latest'

  private feedUrl: string | undefined
  private pending: LinuxDebManifest | undefined
  private downloadedPath: string | undefined

  /**
   * @param currentVersion - Returns the running application version.
   * @param downloadDirectory - Returns the local directory where downloaded `.deb` packages are saved.
   * @param openDownloadedFile - Reveals the verified `.deb` file to the user for installation.
   * @param packagedConfigPath - Optional path to `app-update.yml` when no runtime URL override is set.
   * @param fetchImpl - HTTP fetch implementation, injectable for unit tests.
   */
  constructor(
    private readonly currentVersion: () => string,
    private readonly downloadDirectory: () => string,
    private readonly openDownloadedFile: (filePath: string) => void,
    private readonly packagedConfigPath?: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    super()
  }

  /**
   * Override the generic feed base URL and channel at runtime.
   * @param options - Generic feed URL and optional channel.
   */
  setFeedURL(options: { provider: 'generic'; url: string; channel?: DesktopUpdateChannel }): void {
    this.feedUrl = options.url.replace(/\/+$/u, '')
    if (options.channel !== undefined) this.channel = options.channel
  }

  /**
   * Fetch `<channel>-linux.yml` from the configured feed and compare against the running version.
   * @returns Electron-updater-compatible check result.
   */
  async checkForUpdates(): Promise<UpdateCheckResult> {
    const baseUrl = this.resolveFeedUrl()
    const manifestUrl = `${baseUrl}/${this.channel}-linux.yml`
    const response = await this.fetchImpl(manifestUrl, { cache: 'no-store' })
    if (!response.ok) throw new Error(`desktop update: failed to fetch ${manifestUrl} (${response.status})`)
    const manifest = parseLinuxDebManifest(await response.text())
    const isUpdateAvailable = gt(manifest.version, this.currentVersion())
    this.pending = isUpdateAvailable ? manifest : undefined
    this.downloadedPath = undefined
    const updateInfo: UpdateInfo = {
      version: manifest.version,
      files: [{ url: manifest.path, sha512: manifest.sha512 }],
      path: manifest.path,
      sha512: manifest.sha512,
      releaseDate: new Date().toISOString(),
    }
    return { isUpdateAvailable, updateInfo } as UpdateCheckResult
  }

  /**
   * Download the checked `.deb` package, emit progress, and verify its SHA-512 digest.
   * @returns Paths of downloaded artifacts.
   */
  async downloadUpdate(): Promise<string[]> {
    if (this.pending === undefined) throw new Error('desktop update: no checked Linux update is available')
    const baseUrl = this.resolveFeedUrl()
    const artifactUrl = `${baseUrl}/${encodeURIComponent(this.pending.path)}`
    const response = await this.fetchImpl(artifactUrl)
    if (!response.ok || response.body === null) {
      throw new Error(`desktop update: failed to download ${artifactUrl} (${response.status})`)
    }
    const total = Number(response.headers.get('content-length') ?? '0')
    const targetDir = this.downloadDirectory()
    await mkdir(targetDir, { recursive: true })
    const destination = join(targetDir, basename(this.pending.path))
    const temporary = `${destination}.part`
    const hash = createHash('sha512')
    let transferred = 0
    const writer = createWriteStream(temporary)
    try {
      for await (const chunk of response.body) {
        const buffer = Buffer.from(chunk)
        hash.update(buffer)
        writer.write(buffer)
        transferred += buffer.length
        const percent = total > 0 ? Math.min(100, (transferred / total) * 100) : 0
        const progress: ProgressInfo = {
          total,
          delta: buffer.length,
          transferred,
          percent,
          bytesPerSecond: 0,
        }
        this.emit('download-progress', progress)
      }
      await new Promise<void>((resolveWrite, rejectWrite) => {
        writer.end(() => { resolveWrite() })
        writer.once('error', rejectWrite)
      })
      const actualDigest = hash.digest('base64')
      if (actualDigest !== this.pending.sha512) {
        throw new Error('desktop update: downloaded Linux .deb SHA-512 verification failed')
      }
      await rename(temporary, destination)
    } catch (error) {
      writer.destroy()
      await rm(temporary, { force: true })
      throw error
    }
    this.downloadedPath = destination
    const info: UpdateInfo = {
      version: this.pending.version,
      files: [{ url: this.pending.path, sha512: this.pending.sha512 }],
      path: this.pending.path,
      sha512: this.pending.sha512,
      releaseDate: new Date().toISOString(),
    }
    this.emit('update-downloaded', info)
    return [destination]
  }

  /**
   * Reveal the verified `.deb` package in the file manager so the user can install it with dpkg/software center.
   */
  quitAndInstall(): void {
    if (this.downloadedPath === undefined) throw new Error('desktop update: no downloaded Linux .deb is ready')
    this.openDownloadedFile(this.downloadedPath)
  }

  private resolveFeedUrl(): string {
    const resolved = this.feedUrl ?? (this.packagedConfigPath === undefined ? undefined : readPackagedFeedUrl(this.packagedConfigPath))
    if (resolved === undefined) throw new Error('desktop update: no Linux update feed URL is configured')
    return resolved
  }
}
