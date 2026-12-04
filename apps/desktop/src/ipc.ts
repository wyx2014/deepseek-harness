/** Typed preload operations exposed only by the Electron shell. */

import type { DesktopKeyboardApi, DesktopShortcutsApi } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { IpcMainInvokeEvent } from 'electron'
import type { DesktopBrowserBridge } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import type { DesktopBrowserAutomation } from './browser-plugin-protocol.ts'
import type { DesktopTpcoworkHubApi } from './tpcoworkhub-protocol.ts'

/** IPC channel names kept private to the desktop application bundle. */
export const DESKTOP_IPC = {
  shortcutsInput: 'dsh-desktop:shortcuts-input',
  shortcutsCloseWindow: 'dsh-desktop:shortcuts-close-window',
  shortcutsGet: 'dsh-desktop:shortcuts-get',
  shortcutsEdit: 'dsh-desktop:shortcuts-edit',
  shortcutsChanged: 'dsh-desktop:shortcuts-changed',
  shortcutsRecording: 'dsh-desktop:shortcuts-recording',
  boot: 'dsh-desktop:boot',
  enterWorkspace: 'dsh-desktop:enter-workspace',
  onboardingActive: 'dsh-desktop:onboarding-active',
  onboardingApiKey: 'dsh-desktop:onboarding-api-key',
  bootFailed: 'dsh-desktop:boot-failed',
  bootShown: 'dsh-desktop:boot-shown',
  browserAcquire: 'dsh-desktop:browser-acquire',
  browserRelease: 'dsh-desktop:browser-release',
  browserOpenRequested: 'dsh-desktop:browser-open-requested',
  directoryPick: 'dsh-desktop:directory-pick',
  deviceInfo: 'dsh-desktop:device-info',
  localeBootstrap: 'dsh-desktop:locale-bootstrap',
  localeChanged: 'dsh-desktop:locale-changed',
  updatesStatus: 'dsh-desktop:updates-status',
  updatesOpen: 'dsh-desktop:updates-open',
  updatesPresentation: 'dsh-desktop:updates-presentation',
  nativeThemeSet: 'dsh-desktop:native-theme-set',
  windowFullscreen: 'dsh-desktop:window-fullscreen',
  windowsAppearance: 'dsh-desktop:windows-appearance',
  windowsMenu: 'dsh-desktop:windows-menu',
  notificationShow: 'dsh-desktop:notification-show',
  notificationClick: 'dsh-desktop:notification-click',
  diagnosticsLogRenderer: 'dsh-desktop:diagnostics-log-renderer',
  diagnosticsExportToFile: 'dsh-desktop:diagnostics-export-to-file',
} as const

/** Desktop release update state rendered by desktop-owned UI. */
export type DesktopUpdatePreparationFailureKind = 'stop-failed' | 'tasks-changed' | 'tasks-unavailable'

export interface DesktopUpdateState {
  readonly phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  readonly version?: string
  readonly message?: string
  /** Main-owned diagnostics without subprocess output or credentials; hidden until expanded. */
  readonly technicalDetails?: string
  readonly percent?: number
  readonly failedOperation?: 'check' | 'download' | 'install'
  /** Main-owned preparation cause; UI wording is selected by the active locale. */
  readonly preparationFailure?: DesktopUpdatePreparationFailureKind
}

/** Classified failure copy selected by the Web locale without exposing raw updater diagnostics. */
export type DesktopUpdateFailureKind =
  | 'check'
  | 'check-network'
  | 'download'
  | 'download-network'
  | 'install'
  | 'install-network'
  | 'stop-failed'
  | 'tasks-changed'
  | 'tasks-unavailable'

/** Semantic status content; actions open main-process confirmation dialogs only. */
export interface DesktopUpdatePresentation {
  readonly phase: DesktopUpdateState['phase']
  readonly version?: string
  readonly percent?: number
  readonly failure?: DesktopUpdateFailureKind
}

/** Renderer diagnostic event accepted by `window.dshDesktop.diagnostics.logRendererEvent`. */
export interface DesktopRendererLogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  readonly module?: string
  readonly event?: string
  readonly msg: string
  readonly sessionId?: string
  readonly data?: Record<string, unknown>
  readonly error?: { readonly name?: string; readonly message?: string; readonly stack?: string }
}

/** Options accepted by `window.dshDesktop.diagnostics.exportToFile`. */
export interface DesktopDiagnosticsExportOptions {
  readonly windowHours?: number
  readonly sessionId?: string
  readonly includeSession?: boolean
}

/** Result returned by `window.dshDesktop.diagnostics.exportToFile`. */
export interface DesktopDiagnosticsExportResult {
  readonly canceled: boolean
  readonly filePath?: string
  readonly sizeBytes?: number
  readonly error?: string
}

/** Preload diagnostics surface exposed on `window.dshDesktop.diagnostics`. */
export interface DesktopDiagnosticsApi {
  /** Persist one structured renderer diagnostic event to rolling local logs. */
  logRendererEvent(entry: DesktopRendererLogEntry): void
  /** Prompt for a destination and save a redacted diagnostic ZIP bundle from the Host. */
  exportToFile(options?: DesktopDiagnosticsExportOptions): Promise<DesktopDiagnosticsExportResult>
}

/** Product documents cannot supply update versions, package URLs, or installation authorization. */
export interface DshDesktopProductApi {
  readonly protocolVersion: 1
  readonly browser: DesktopBrowserBridge
  readonly browserAutomation: DesktopBrowserAutomation
  readonly tpcoworkHub: DesktopTpcoworkHubApi
  readonly diagnostics: DesktopDiagnosticsApi
  readonly keyboard: DesktopKeyboardApi
  readonly shortcuts: DesktopShortcutsApi
  /**
   * Local machine description for the feedback questionnaire.
   * @returns `name=value` fields separated by `; `, with no hostname, user name, or serial number.
   */
  deviceInfo(): Promise<string>
  /** System notifications for background task results; skipped while an application window is focused. */
  readonly notifications: {
    /**
     * @param notification - Localized copy, a click target and a deduplication key.
     * @returns Whether a system notification was shown.
     */
    show(notification: { id: string; key: string; title: string; body: string }): Promise<boolean>
    /** Receive the target of each clicked notification, after the window has been focused. */
    subscribe(listener: (id: string) => void): () => void
  }
  readonly updates: {
    status(): Promise<DesktopUpdatePresentation>
    open(): Promise<void>
    subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
  }
}

/** Scheme of Desktop-owned application documents. */
export const SCHEME = 'dsh-app'

/**
 * Reject IPC outside the allowed Desktop document origins.
 * @param event - IPC caller whose frame URL supplies the origin.
 * @param hostnames - Desktop document hosts allowed for this operation.
 */
export function assertDesktopSender(event: IpcMainInvokeEvent, hostnames: readonly string[]): void {
  const senderFrame = event.senderFrame
  if (senderFrame === null) throw new Error('dsh desktop: rejected IPC without a sender frame')
  const url = new URL(senderFrame.url)
  if (url.protocol !== `${SCHEME}:` || !hostnames.includes(url.hostname)) {
    throw new Error('dsh desktop: rejected IPC from an unowned renderer')
  }
}
