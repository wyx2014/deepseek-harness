import { describe, expect, it, vi } from 'vitest'
import type { NativeCommandRunner } from '@deepseek-ai/dsh-native-command'
import {
  DEFAULT_APPLICATION_DIRECTORY,
  defaultWorkspaceDirectory,
  resolveLegacyApplicationDirectories,
  validateDirectorySegment,
  validateDocumentsDirectory,
} from '../src/default-directory.ts'

describe('system Documents directory', () => {
  it.each([
    ['darwin', '/Users/a/文档/\n', '/Users/a/文档/deepseek-harness/default-workspace', 'osascript'],
    ['win32', 'D:\\Redirected Documents\r\n', 'D:\\Redirected Documents\\deepseek-harness\\default-workspace', 'powershell.exe'],
    ['linux', '/home/a/My Documents\n', '/home/a/My Documents/deepseek-harness/default-workspace', 'xdg-user-dir'],
  ] as const)('uses the %s account directory and preserves spaces and Unicode', async (platform, stdout, path, command) => {
    const run = vi.fn<NativeCommandRunner>(async () => ({ stdout, stderr: '' }))
    const signal = new AbortController().signal
    await expect(defaultWorkspaceDirectory(undefined, signal, { platform, run })).resolves.toBe(path)
    expect(run).toHaveBeenCalledWith(command, expect.any(Array), signal, 'hidden')
  })

  it('uses the configured directory and custom applicationDirectory without a system lookup', async () => {
    const run = vi.fn<NativeCommandRunner>()
    await expect(defaultWorkspaceDirectory('/documents', new AbortController().signal, { platform: 'linux', run }))
      .resolves.toBe(`/documents/${DEFAULT_APPLICATION_DIRECTORY}/default-workspace`)
    await expect(defaultWorkspaceDirectory('/documents', new AbortController().signal, {
      platform: 'linux', run, applicationDirectory: ' tpcowork ',
    })).resolves.toBe('/documents/tpcowork/default-workspace')
    expect(run).not.toHaveBeenCalled()
  })

  it.each(['', '\r\n', '/home/a\n', '/home/a/\n'])('falls back to ~/Documents on Linux when xdg-user-dir returns %j', async (stdout) => {
    const run: NativeCommandRunner = async () => ({ stdout, stderr: '' })
    await expect(defaultWorkspaceDirectory(undefined, new AbortController().signal, {
      platform: 'linux', home: '/home/a', run, applicationDirectory: 'tpcowork',
    })).resolves.toBe('/home/a/Documents/tpcowork/default-workspace')
  })

  it('falls back to ~/Documents on Linux when xdg-user-dir is missing or exits non-zero, unless aborted', async () => {
    const run: NativeCommandRunner = async () => { throw new Error('ENOENT xdg-user-dir') }
    await expect(defaultWorkspaceDirectory(undefined, new AbortController().signal, {
      platform: 'linux', home: '/home/kylin', run, applicationDirectory: 'tpcowork',
    })).resolves.toBe('/home/kylin/Documents/tpcowork/default-workspace')

    // Uses os.homedir() when internals.home is omitted.
    await expect(defaultWorkspaceDirectory(undefined, new AbortController().signal, {
      platform: 'linux', run, applicationDirectory: 'tpcowork',
    })).resolves.toMatch(/\/Documents\/tpcowork\/default-workspace$/)

    // Invalid home directory still fails loud.
    await expect(defaultWorkspaceDirectory(undefined, new AbortController().signal, {
      platform: 'linux', home: 'relative-home', run,
    })).rejects.toThrow('fully qualified')

    // Cancellation during xdg-user-dir lookup propagates instead of falling back.
    const abort = new AbortController()
    const abortedRun: NativeCommandRunner = async () => {
      abort.abort()
      throw new Error('aborted')
    }
    await expect(defaultWorkspaceDirectory(undefined, abort.signal, {
      platform: 'linux', home: '/home/kylin', run: abortedRun,
    })).rejects.toThrow('aborted')
  })

  it('rejects empty Documents output on darwin and win32', async () => {
    const empty: NativeCommandRunner = async () => ({ stdout: '\n', stderr: '' })
    await expect(defaultWorkspaceDirectory(undefined, new AbortController().signal, { platform: 'darwin', run: empty }))
      .rejects.toThrow('unavailable')
    await expect(defaultWorkspaceDirectory(undefined, new AbortController().signal, { platform: 'win32', run: empty }))
      .rejects.toThrow('unavailable')
  })

  it('propagates lookup failure and cancellation', async () => {
    const run: NativeCommandRunner = async () => { throw new Error('lookup denied') }
    await expect(defaultWorkspaceDirectory(undefined, new AbortController().signal, { platform: 'darwin', run }))
      .rejects.toThrow('lookup denied')
    await expect(defaultWorkspaceDirectory('/documents', AbortSignal.abort(), { platform: 'linux' }))
      .rejects.toThrow()
    await expect(defaultWorkspaceDirectory(undefined, new AbortController().signal, { platform: 'freebsd' }))
      .rejects.toThrow('unavailable')
  })

  it.each(['', '   ', '.', '..', 'a/b', 'a\\b', 'a\0b'])('rejects invalid applicationDirectory segment %j', (segment) => {
    expect(() => validateDirectorySegment(segment)).toThrow('single directory name')
  })

  it('normalizes, deduplicates, and filters legacyApplicationDirectories per platform', () => {
    expect(resolveLegacyApplicationDirectories('tpcowork', [' deepseek-harness ', 'tpcowork', 'deepseek-harness', 'Tpcowork'], 'linux'))
      .toEqual(['deepseek-harness', 'Tpcowork'])
    expect(resolveLegacyApplicationDirectories('tpcowork', [' deepseek-harness ', 'TPCOWORK', 'DeepSeek-Harness'], 'win32'))
      .toEqual(['deepseek-harness'])
  })

  it.each(['relative', 'C:relative', '\\rooted'])('rejects a Windows path without a fully qualified root: %s', (path) => {
    expect(() => validateDocumentsDirectory(path, 'win32')).toThrow('fully qualified')
  })

  it('accepts redirected UNC Documents directories', () => {
    expect(validateDocumentsDirectory('\\\\server\\share\\Documents', 'win32')).toBe('\\\\server\\share\\Documents')
    expect(() => validateDocumentsDirectory('relative', 'linux')).toThrow('fully qualified')
  })
})
