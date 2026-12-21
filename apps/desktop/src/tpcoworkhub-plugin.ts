/** Optional TP Cowork Hub plugin adapter. All website authentication logic lives in the installed payload. */
import { access } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import type { BrowserWindow } from 'electron'
import type { TpcoworkHubAccountState, TpcoworkHubInstallUpdateResult } from './tpcoworkhub-protocol.ts'

const unavailable = (): TpcoworkHubAccountState => ({ status: 'unavailable', phase: 'idle', error: 'failed' })

function sanitizeProtocolAuthError(error: unknown, code: string): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return text
    .replaceAll(code, '[REDACTED]')
    .replace(/dsh:\/\/auth[^\s"'`)]*/giu, 'dsh://auth?[REDACTED]')
}

/** Native authentication operations owned by the optional plugin. */
export interface DesktopTpcoworkHubExtension {
  state(): Promise<TpcoworkHubAccountState>
  start(): Promise<TpcoworkHubAccountState>
  cancel(): Promise<TpcoworkHubAccountState>
  signOut(): Promise<TpcoworkHubAccountState>
  /** Optional `dsh://auth` handoff entry; omitted by older installed plugins. */
  handleProtocolAuth?(code: string): Promise<TpcoworkHubAccountState>
  /** Optional local update installation entry; omitted by older installed plugins. */
  installUpdate?(version: string): Promise<TpcoworkHubInstallUpdateResult>
  dispose(): Promise<void>
}

/** Native dependencies available to the TP Cowork Hub adapter. */
export interface DesktopTpcoworkHubPluginOptions {
  readonly owner: () => BrowserWindow | undefined
  readonly hostUrl: () => string | undefined
  readonly send: (url: string, init: RequestInit) => Promise<Response>
  readonly changed: (state: TpcoworkHubAccountState) => void
  readonly quitAndLaunchUpdater?: (launch?: () => Promise<void> | void) => Promise<boolean>
  readonly openInstaller?: (installerPath: string) => Promise<string>
  readonly revealInstaller?: (filePath: string) => void
}

function isExtension(value: unknown): value is DesktopTpcoworkHubExtension {
  return typeof value === 'object' && value !== null && ['state', 'start', 'cancel', 'signOut', 'dispose']
    .every(name => typeof Reflect.get(value, name) === 'function')
}

function isFactory(value: unknown): value is (options: DesktopTpcoworkHubPluginOptions) => unknown {
  return typeof value === 'function'
}

/** Loads the native payload on first use; an absent payload keeps the account visibly unavailable. */
export class DesktopTpcoworkHubPlugin {
  private extension: DesktopTpcoworkHubExtension | undefined
  private loading: Promise<DesktopTpcoworkHubExtension> | undefined
  private pendingAuthCode: string | undefined
  private authDrain: Promise<TpcoworkHubAccountState | undefined> | undefined
  private disposed = false
  private ready: boolean

  /**
   * @param path - Installed native ESM payload.
   * @param options - Current window, Host and change-publishing authority.
   * @param ready - Whether protocol-auth delivery may run immediately; false queues the latest code until `setReady(true)`.
   */
  constructor(
    private readonly path: string,
    private readonly options: DesktopTpcoworkHubPluginOptions,
    ready = true,
  ) {
    this.ready = ready
  }

  private load(): Promise<DesktopTpcoworkHubExtension> {
    this.loading ??= (async () => {
      await access(this.path)
      const module: unknown = await import(pathToFileURL(this.path).href)
      if (typeof module !== 'object' || module === null || !('createDesktopTpcoworkHub' in module)
        || !isFactory(module.createDesktopTpcoworkHub)) throw new Error('Invalid desktop TP Cowork Hub plugin export')
      const extension: unknown = module.createDesktopTpcoworkHub(this.options)
      if (!isExtension(extension)) throw new Error('Incompatible desktop TP Cowork Hub plugin API')
      this.extension = extension
      return extension
    })().catch((error: unknown) => { this.loading = undefined; throw error })
    return this.loading
  }

  private async run(operation: (extension: DesktopTpcoworkHubExtension) => Promise<TpcoworkHubAccountState>)
    : Promise<TpcoworkHubAccountState> {
    try { return await operation(await this.load()) }
    catch (error) { console.error('Desktop TP Cowork Hub adapter failed', error); return unavailable() }
  }

  private canDrainProtocolAuth(): boolean {
    return this.ready && !this.disposed && this.pendingAuthCode !== undefined
  }

  private takePendingAuthCode(): string | undefined {
    if (!this.ready || this.disposed || this.pendingAuthCode === undefined) return undefined
    const code = this.pendingAuthCode
    this.pendingAuthCode = undefined
    return code
  }

  private drainProtocolAuth(): Promise<TpcoworkHubAccountState | undefined> {
    this.authDrain ??= (async () => {
      let latest: TpcoworkHubAccountState | undefined
      while (this.canDrainProtocolAuth()) {
        let extension: DesktopTpcoworkHubExtension
        try { extension = this.extension ?? await this.load() }
        catch (error) {
          this.pendingAuthCode = undefined
          console.error('Desktop TP Cowork Hub adapter failed', error)
          return unavailable()
        }
        const code = this.takePendingAuthCode()
        if (code === undefined) return latest
        if (typeof extension.handleProtocolAuth !== 'function') return undefined
        try { latest = await extension.handleProtocolAuth(code) }
        catch (error) {
          console.error('Desktop TP Cowork Hub protocol auth failed:', sanitizeProtocolAuthError(error, code))
          latest = unavailable()
        }
      }
      return latest
    })().finally(() => {
      this.authDrain = undefined
      if (this.canDrainProtocolAuth()) {
        void this.drainProtocolAuth()
      }
    })
    return this.authDrain
  }

  state(): Promise<TpcoworkHubAccountState> { return this.run(extension => extension.state()) }
  start(): Promise<TpcoworkHubAccountState> { return this.run(extension => extension.start()) }
  cancel(): Promise<TpcoworkHubAccountState> { return this.run(extension => extension.cancel()) }
  signOut(): Promise<TpcoworkHubAccountState> { return this.run(extension => extension.signOut()) }

  private isDisposed(): boolean { return this.disposed }

  /**
   * Delegate verified local update installation to the optional native plugin.
   * @param version - Target release version string.
   * @returns plugin handoff result, or `{ ok: false, error: 'unsupported' }` when unavailable.
   */
  async installUpdate(version: string): Promise<TpcoworkHubInstallUpdateResult> {
    if (this.isDisposed()) return { ok: false, error: 'unsupported' }
    let extension: DesktopTpcoworkHubExtension
    try { extension = this.extension ?? await this.load() }
    catch (error) { console.error('Desktop TP Cowork Hub adapter failed', error); return { ok: false, error: 'unsupported' } }
    if (this.isDisposed() || typeof extension.installUpdate !== 'function') return { ok: false, error: 'unsupported' }
    try { return await extension.installUpdate(version) }
    catch (error) {
      console.error('Desktop TP Cowork Hub update install failed', error)
      return { ok: false, error: error instanceof Error && error.message !== '' ? error.message : 'failed' }
    }
  }

  /**
   * Update whether Host dependencies are ready to process `dsh://auth` handoff codes.
   * Becoming ready immediately drains any queued code without eagerly loading the plugin when no code is pending.
   * @param ready - true when the Host and primary window are ready to commit protocol authentication.
   * @returns the resulting account state when a queued code ran, otherwise undefined.
   */
  setReady(ready: boolean): Promise<TpcoworkHubAccountState | undefined> {
    this.ready = ready
    if (!ready || this.disposed || this.pendingAuthCode === undefined) return Promise.resolve(undefined)
    return this.drainProtocolAuth()
  }

  /**
   * Forward a validated `dsh://auth` handoff code to the optional native plugin.
   * Buffers only the latest code while unready, loading, or running an earlier handoff, and skips without error
   * when an older plugin omits `handleProtocolAuth`.
   * @param code - Validated handoff code; never logged.
   * @returns the resulting account state when handled, or undefined when queued, unsupported, or disposed.
   */
  handleProtocolAuth(code: string): Promise<TpcoworkHubAccountState | undefined> {
    if (this.disposed) return Promise.resolve(undefined)
    this.pendingAuthCode = code
    if (!this.ready) return Promise.resolve(undefined)
    return this.drainProtocolAuth()
  }

  /** Await active protocol auth and the native adapter's final cleanup; never throws when the payload failed to load. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.ready = false
    this.pendingAuthCode = undefined
    try { await this.authDrain }
    catch (_error) { /* drainProtocolAuth() already handled and reported protocol-auth failures. */ }
    try { const extension = this.extension ?? await this.loading; await extension?.dispose() }
    catch (_error) { /* run() or drainProtocolAuth() already reported a failed load; no adapter was created to clean up. */ }
  }
}
