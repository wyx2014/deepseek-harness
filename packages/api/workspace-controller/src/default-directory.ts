/** Resolve the Host account's Documents directory for first-use Workspace creation. */

import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { runNativeCommand, type NativeCommandRunner } from '@deepseek-ai/dsh-native-command'
import { DEFAULT_WORKSPACE_DIRECTORY } from './default-workspace.ts'

/** Default application directory segment under Documents when unconfigured. */
export const DEFAULT_APPLICATION_DIRECTORY = 'deepseek-harness'

/** Platform observations replaceable in directory-resolution tests. */
interface DocumentsDirectoryInternals {
  readonly platform?: NodeJS.Platform
  readonly home?: string
  readonly run?: NativeCommandRunner
  readonly applicationDirectory?: string
}

/**
 * Validate a single directory name used under the account Documents directory.
 * @param name - configured directory segment.
 * @param label - configuration field name reported on failure.
 * @returns the trimmed single directory segment.
 */
export function validateDirectorySegment(name: string, label = 'applicationDirectory'): string {
  const trimmed = name.trim()
  if (
    trimmed === ''
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('\0')
  ) {
    throw new Error(`${label} must be a single directory name: '${name}'`)
  }
  return trimmed
}

/**
 * Validate and normalize legacy application directory names, deduplicating and
 * excluding entries equal to `applicationDirectory`.
 * @param applicationDirectory - active validated application directory segment.
 * @param legacyApplicationDirectories - configured legacy directory names.
 * @param platform - Host platform; injectable for case-sensitivity tests.
 * @returns deduplicated legacy application directory segments.
 */
export function resolveLegacyApplicationDirectories(
  applicationDirectory: string,
  legacyApplicationDirectories: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const keyOf = (segment: string): string => platform === 'win32' ? segment.toLowerCase() : segment
  const seen = new Set<string>([keyOf(applicationDirectory)])
  const result: string[] = []
  for (const entry of legacyApplicationDirectories) {
    const validated = validateDirectorySegment(entry, 'legacyApplicationDirectories')
    const key = keyOf(validated)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(validated)
  }
  return result
}

/**
 * Validate a configured or OS-returned Documents path without resolving it against cwd.
 * @param directory - fully qualified directory spelling.
 * @param platform - Host platform.
 * @returns the normalized directory.
 */
export function validateDocumentsDirectory(directory: string, platform: NodeJS.Platform = process.platform): string {
  const paths = platform === 'win32' ? win32 : posix
  const root = paths.parse(directory).root
  if (!paths.isAbsolute(directory) || (platform === 'win32' && (root === '\\' || root === '/'))) {
    throw new Error(`Documents directory must be fully qualified: '${directory}'`)
  }
  return paths.normalize(directory)
}

/**
 * Resolve the first-use directory on the Host without creating files.
 * @param documentsDirectory - explicit deployment override for the system Documents directory.
 * @param signal - caller lifetime and lookup deadline.
 * @param internals - platform facts, application directory segment, and native command runner.
 * @returns the absolute candidate path.
 */
export async function defaultWorkspaceDirectory(
  documentsDirectory: string | undefined,
  signal: AbortSignal,
  internals: DocumentsDirectoryInternals = {},
): Promise<string> {
  const platform = internals.platform ?? process.platform
  const paths = platform === 'win32' ? win32 : posix
  const applicationDirectory = validateDirectorySegment(
    internals.applicationDirectory ?? DEFAULT_APPLICATION_DIRECTORY,
  )
  signal.throwIfAborted()
  let directory = documentsDirectory
  if (directory === undefined) {
    const run = internals.run ?? runNativeCommand
    switch (platform) {
      case 'darwin': {
        const { stdout } = await run('osascript', [
          '-e', 'POSIX path of (path to documents folder from user domain without folder creation)',
        ], signal, 'hidden')
        directory = stdout.replace(/[\r\n]+$/, '')
        if (directory === '') throw new Error('system Documents directory is unavailable')
        break
      }
      case 'win32': {
        const { stdout } = await run('powershell.exe', [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
          '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
          + '[Environment]::GetFolderPath([Environment+SpecialFolder]::MyDocuments, '
          + '[Environment+SpecialFolderOption]::DoNotVerify)',
        ], signal, 'hidden')
        directory = stdout.replace(/[\r\n]+$/, '')
        if (directory === '') throw new Error('system Documents directory is unavailable')
        break
      }
      case 'linux': {
        let xdgDirectory = ''
        try {
          const { stdout } = await run('xdg-user-dir', ['DOCUMENTS'], signal, 'hidden')
          xdgDirectory = stdout.replace(/[\r\n]+$/, '')
        } catch (error: unknown) {
          if (signal.aborted) throw error
        }
        const home = internals.home ?? homedir()
        // XDG reports empty or the home directory when Documents is disabled,
        // and minimal Linux desktops such as Kylin may omit xdg-user-dir.
        const isHome = paths.normalize(xdgDirectory).replace(/\/+$/, '') === paths.normalize(home).replace(/\/+$/, '')
        directory = xdgDirectory === '' || isHome
          ? paths.join(validateDocumentsDirectory(home, platform), 'Documents')
          : xdgDirectory
        break
      }
      default:
        throw new Error(`system Documents directory is unavailable on ${platform}`)
    }
  }
  directory = validateDocumentsDirectory(directory, platform)
  signal.throwIfAborted()
  return paths.join(directory, applicationDirectory, DEFAULT_WORKSPACE_DIRECTORY)
}
