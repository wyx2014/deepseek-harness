/** Host Workspace Remote owner: explicit commands and reconnect-safe state. */

import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-cmdline'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { WorkspaceCommands } from './commands.ts'
import { DirectoryPickerController } from './directory-picker.ts'
import { WorkspaceFeed, workspaceView } from './feed.ts'
import {
  DEFAULT_APPLICATION_DIRECTORY,
  defaultWorkspaceDirectory,
  resolveLegacyApplicationDirectories,
  validateDirectorySegment,
  validateDocumentsDirectory,
} from './default-directory.ts'
import { DEFAULT_WORKSPACE_DIRECTORY, LEGACY_DEFAULT_WORKSPACE_TITLE } from './default-workspace.ts'
import type {
  WorkspaceArchiveSessionRequest,
  WorkspaceArchiveValue,
  WorkspaceBaseline,
  WorkspaceCreateRequest,
  WorkspaceCreateValue,
  WorkspaceDeleteRequest,
  WorkspaceDeleteValue,
  WorkspaceFollowFrame,
  WorkspaceId,
  WorkspaceInsertBeforeRequest,
  WorkspaceInsertSessionBeforeRequest,
  WorkspaceOrderValue,
  WorkspacePinSessionRequest,
  WorkspacePinValue,
  WorkspaceRenameRequest,
  WorkspaceUnarchiveSessionRequest,
  WorkspaceUnpinSessionRequest,
  WorkspaceValue,
} from './types.ts'

export type * from './types.ts'
export { DirectoryPickerController } from './directory-picker.ts'

/** First-use directory policy for the Host account. */
export interface Config {
  /** Override the system Documents directory with a fully qualified path. */
  documentsDirectory?: string
  /** Maximum duration of the operating system's Documents lookup. */
  documentsLookupTimeoutMs?: number
  /** Single directory segment under Documents that holds the default Workspace. */
  applicationDirectory?: string
  /** Previous application directory segments whose legacy default Workspaces migrate automatically. */
  legacyApplicationDirectories?: string[]
}

/** Directory policy after schema defaults have been applied. */
type ResolvedConfig = Config & {
  documentsLookupTimeoutMs: number
  applicationDirectory: string
  legacyApplicationDirectories: string[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Workspace business API and Remote namespace owner. */
    workspaceController: WorkspaceController
  }
}

/** Host service backing the generated `ctx.remote.workspace` namespace. */
export class WorkspaceController extends TypertRemoteService {
  static inject = ['remoteAccess', 'typert', 'workspaceRegistry']

  static Config: z<Config, ResolvedConfig> = z.object({
    documentsDirectory: z.string(),
    documentsLookupTimeoutMs: z.natural().min(1).default(10_000),
    applicationDirectory: z.string().default(DEFAULT_APPLICATION_DIRECTORY),
    legacyApplicationDirectories: z.array(z.string()).default([]),
  })

  private readonly config: ResolvedConfig
  private readonly commands: WorkspaceCommands
  private readonly feed: WorkspaceFeed
  private readonly lifetime = new AbortController()
  private legacyMigration?: Promise<void>

  /**
   * @param ctx - Host context containing the Workspace registry.
   * @param config - first-use directory policy.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'workspaceController', { namespace: 'workspace' })
    ctx.typert.resources.register('workspace', { field: 'workspaceId' })
    const raw = WorkspaceController.Config(config)
    if (raw.documentsDirectory !== undefined) validateDocumentsDirectory(raw.documentsDirectory)
    const applicationDirectory = validateDirectorySegment(raw.applicationDirectory, 'applicationDirectory')
    const legacyApplicationDirectories = resolveLegacyApplicationDirectories(
      applicationDirectory,
      raw.legacyApplicationDirectories,
    )
    this.config = { ...raw, applicationDirectory, legacyApplicationDirectories }
    this.commands = new WorkspaceCommands(ctx)
    this.feed = new WorkspaceFeed(ctx)
    ctx.effect(() => () => { this.lifetime.abort() }, 'workspace-controller.lifetime')
    // Run legacy default Workspace reconciliation after launcher startup commits
    // `appReady` so startup plugins have registered retention guards first.
    const ready = ctx.get('appReady')
    if (ready !== undefined && this.config.legacyApplicationDirectories.length > 0) {
      ctx.effect(() => ready.onReady(() => { void this.ensureLegacyMigration() }), 'workspace-controller.legacyMigration')
    }
    // This package is the Loader entry for both Remote owners it hosts: the
    // directory-picking seam is abstract and never an entry itself. The child
    // stays pending until a picking backend is composed, so a host without one
    // registers no picking namespace instead of answering an unservable verb.
    ctx.plugin(DirectoryPickerController)
  }

  /**
   * Create or idempotently resolve one Workspace over an existing directory.
   * @param request - directory path to register.
   * @returns the Workspace and whether this call created it.
   */
  @Remote('create')
  create(request: WorkspaceCreateRequest): Promise<WorkspaceCreateValue> {
    return this.commands.create(request)
  }

  /**
   * Initialize or reuse the default Workspace during first-use startup. The
   * directory name is fixed, so the Host never renames or relocates an
   * existing default; its initial title is that same name, which browser
   * consumers label in the reader's language.
   * @param signal - caller lifetime; cancels native directory lookup.
   * @returns the durable Workspace, or undefined when first-use initialization is ineligible; creates no Session or message.
   */
  @Remote('initializeDefault')
  async initializeDefault(signal: AbortSignal): Promise<WorkspaceValue | undefined> {
    await this.awaitLegacyMigration(signal)
    const workspace = await this.ctx.workspaceRegistry.initializeDefault(async () => {
      const timeout = AbortSignal.timeout(this.config.documentsLookupTimeoutMs)
      return await defaultWorkspaceDirectory(
        this.config.documentsDirectory,
        AbortSignal.any([signal, timeout]),
        { applicationDirectory: this.config.applicationDirectory },
      )
    })
    return workspace === undefined ? undefined : { workspace: workspaceView(workspace) }
  }

  /**
   * Rename one Workspace to a unique non-blank title.
   * @param request - Workspace identity and proposed title.
   * @returns the updated Workspace projection.
   */
  @Remote('rename')
  rename(request: WorkspaceRenameRequest): Promise<WorkspaceValue> {
    return this.commands.rename(request)
  }

  /**
   * Remove one Workspace registration while retaining files and Sessions.
   * @param request - Workspace identity to remove.
   * @returns deletion confirmation.
   */
  @Remote('delete')
  delete(request: WorkspaceDeleteRequest): Promise<WorkspaceDeleteValue> {
    return this.commands.delete(request)
  }

  /**
   * Move one Workspace within the registry display order.
   * @param request - moved Workspace and optional anchor.
   * @returns the complete resulting Workspace order.
   */
  @Remote('insertBefore')
  insertBefore(request: WorkspaceInsertBeforeRequest): Promise<WorkspaceOrderValue> {
    return this.commands.insertBefore(request)
  }

  /**
   * Move one accounted Session within a Workspace.
   * @param request - Workspace, Session, and optional anchor identities.
   * @returns the updated Workspace projection.
   */
  @Remote('insertSessionBefore')
  insertSessionBefore(request: WorkspaceInsertSessionBeforeRequest): Promise<WorkspaceValue> {
    return this.commands.insertSessionBefore(request)
  }

  /**
   * Hide one known Session from Workspace grouping surfaces.
   * @param request - Session identity to archive.
   * @returns the complete resulting archive set.
   */
  @Remote('archiveSession')
  archiveSession(request: WorkspaceArchiveSessionRequest): Promise<WorkspaceArchiveValue> {
    return this.commands.archiveSession(request)
  }

  /**
   * Restore one archived Session to Workspace grouping surfaces.
   * @param request - Session identity to unarchive.
   * @returns the complete resulting archive set.
   */
  @Remote('unarchiveSession')
  unarchiveSession(request: WorkspaceUnarchiveSessionRequest): Promise<WorkspaceArchiveValue> {
    return this.commands.unarchiveSession(request)
  }

  /**
   * Surface one known unarchived Session ahead of unpinned Sessions.
   * @param request - Session identity to pin.
   * @returns the complete resulting pin set, most recently pinned first.
   */
  @Remote('pinSession')
  pinSession(request: WorkspacePinSessionRequest): Promise<WorkspacePinValue> {
    return this.commands.pinSession(request)
  }

  /**
   * Remove one Session's pin without changing its saved Session order.
   * @param request - Session identity to unpin.
   * @returns the complete resulting pin set, most recently pinned first.
   */
  @Remote('unpinSession')
  unpinSession(request: WorkspaceUnpinSessionRequest): Promise<WorkspacePinValue> {
    return this.commands.unpinSession(request)
  }

  /**
   * Stream a complete Workspace baseline followed by ordered increments. A
   * non-owner receives only the Workspaces and Sessions `allows()` admits.
   * When a delivered Workspace is no longer admitted at its next change or
   * the next order change, the stream sends a `replace` frame with the
   * complete filtered state instead of a `remove`, because a Client never
   * resurrects a removed Workspace; a `remove` frame reports a deletion and
   * reaches only a Client that received that Workspace.
   * @param signal - generation cancellation.
   * @returns baseline followed by ordered Workspace increments.
   */
  @Remote({ mode: 'stream' })
  async *follow(signal: AbortSignal): AsyncIterable<WorkspaceFollowFrame> {
    await this.awaitLegacyMigration(signal)
    const access = this.ctx.remoteAccess
    const visible = (workspaceId: WorkspaceId): boolean => access.allows({ kind: 'workspace', id: workspaceId })
    const sessions = (sessionIds: readonly SessionId[]): SessionId[] =>
      sessionIds.filter(sessionId => access.allows({ kind: 'session', id: sessionId }))
    /** Workspaces this generation has delivered and not yet removed. */
    const delivered = new Set<WorkspaceId>()
    /** The admitted part of `value`; it becomes the delivered set. */
    const filtered = (value: WorkspaceBaseline): WorkspaceBaseline => {
      const items = value.items.filter(item => visible(item.workspaceId))
      delivered.clear()
      for (const item of items) delivered.add(item.workspaceId)
      const defaultWorkspaceId = value.defaultWorkspaceId !== undefined && visible(value.defaultWorkspaceId)
        ? value.defaultWorkspaceId
        : undefined
      const previousDefaultWorkspaceId =
        defaultWorkspaceId !== undefined
        && value.previousDefaultWorkspaceId !== undefined
        && visible(value.previousDefaultWorkspaceId)
          ? value.previousDefaultWorkspaceId
          : undefined
      return {
        items: items.map(item => ({ ...item, sessionIds: sessions(item.sessionIds) })),
        archivedSessionIds: sessions(value.archivedSessionIds),
        pinnedSessionIds: sessions(value.pinnedSessionIds),
        ...(defaultWorkspaceId === undefined ? {} : { defaultWorkspaceId }),
        ...(previousDefaultWorkspaceId === undefined ? {} : { previousDefaultWorkspaceId }),
      }
    }
    for await (const frame of this.feed.follow(signal)) {
      switch (frame.type) {
        case 'baseline':
          yield { type: 'baseline', value: filtered(frame.value) }
          break
        case 'upsert': {
          const workspaceId = frame.workspace.workspaceId
          if (visible(workspaceId)) {
            delivered.add(workspaceId)
            yield { type: 'upsert', workspace: { ...frame.workspace, sessionIds: sessions(frame.workspace.sessionIds) } }
          } else if (delivered.has(workspaceId)) {
            yield { type: 'replace', value: filtered(this.feed.baseline()) }
          }
          break
        }
        case 'remove':
          if (delivered.delete(frame.workspaceId)) yield frame
          break
        case 'order':
          if (frame.workspaceIds.some(workspaceId => delivered.has(workspaceId) && !visible(workspaceId))) {
            yield { type: 'replace', value: filtered(this.feed.baseline()) }
          } else {
            yield { type: 'order', workspaceIds: frame.workspaceIds.filter(visible) }
          }
          break
        case 'archived':
          yield { type: 'archived', archivedSessionIds: sessions(frame.archivedSessionIds) }
          break
        case 'pinned':
          yield { type: 'pinned', pinnedSessionIds: sessions(frame.pinnedSessionIds) }
          break
        /* v8 ignore next -- closed follow-frame union. */
        default:
          assertNever(frame)
      }
    }
  }

  private ensureLegacyMigration(): Promise<void> {
    if (this.legacyMigration === undefined) {
      this.legacyMigration = this.runLegacyMigration()
    }
    return this.legacyMigration
  }

  private async runLegacyMigration(): Promise<void> {
    try {
      await this.ctx.workspaceRegistry.reconcileLegacyDefault({
        legacyApplicationDirectories: this.config.legacyApplicationDirectories,
        defaultDirectoryName: DEFAULT_WORKSPACE_DIRECTORY,
        legacyTitle: LEGACY_DEFAULT_WORKSPACE_TITLE,
        resolveTarget: async () => {
          const timeout = AbortSignal.timeout(this.config.documentsLookupTimeoutMs)
          return await defaultWorkspaceDirectory(
            this.config.documentsDirectory,
            AbortSignal.any([this.lifetime.signal, timeout]),
            { applicationDirectory: this.config.applicationDirectory },
          )
        },
      })
    } catch (error: unknown) {
      if (!this.lifetime.signal.aborted) {
        this.ctx.logger.warn(`workspace-controller: legacy default Workspace migration failed: ${String(error)}`)
      }
    }
  }

  private async awaitLegacyMigration(signal: AbortSignal): Promise<void> {
    if (this.config.legacyApplicationDirectories.length === 0 || signal.aborted) return
    const pending = this.ensureLegacyMigration()
    const wait = Promise.withResolvers<void>()
    const finish = (): void => { wait.resolve() }
    signal.addEventListener('abort', finish, { once: true })
    const timer = setTimeout(finish, this.config.documentsLookupTimeoutMs)
    try {
      await Promise.race([pending, wait.promise])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
    }
  }
}

/* v8 ignore next 3 -- closed-union backstop. */
function assertNever(value: never): never {
  throw new Error(`unreachable Workspace follow frame: ${JSON.stringify(value)}`)
}

export default WorkspaceController
