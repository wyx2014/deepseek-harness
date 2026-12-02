import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: true, getVersion: () => '0.2.2' } }))
vi.mock('electron-updater', () => ({ default: { autoUpdater: {} } }))

import { LinuxDebUpdater, parseLinuxDebManifest } from '../src/linux-deb-updater.ts'
import { DesktopUpdateCoordinator } from '../src/update-coordinator.ts'

describe('LinuxDebUpdater', () => {
  it('checks latest-linux.yml, downloads .deb, verifies SHA-512, and reveals installer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-linux-deb-'))
    try {
      const debBytes = Buffer.from('fake-deb-package-0.2.3')
      const sha512 = createHash('sha512').update(debBytes).digest('base64')
      const yaml = `version: 0.2.3\npath: tpcowork-0.2.3-linux-x64-unsigned.deb\nsha512: ${sha512}\n`
      expect(parseLinuxDebManifest(yaml)).toEqual({
        version: '0.2.3',
        path: 'tpcowork-0.2.3-linux-x64-unsigned.deb',
        sha512,
      })

      const revealed: string[] = []
      const fakeFetch: typeof fetch = vi.fn(async (input) => {
        const url = String(input)
        if (url.endsWith('/latest-linux.yml')) {
          return new Response(yaml, { status: 200 })
        }
        if (url.endsWith('/tpcowork-0.2.3-linux-x64-unsigned.deb')) {
          return new Response(debBytes, {
            status: 200,
            headers: { 'content-length': String(debBytes.length) },
          })
        }
        return new Response('not found', { status: 404 })
      })

      const updater = new LinuxDebUpdater(
        () => '0.2.2',
        () => dir,
        (filePath) => { revealed.push(filePath) },
        undefined,
        fakeFetch,
      )
      const coordinator = new DesktopUpdateCoordinator(
        (state) => state,
        async () => true,
        updater,
        () => true,
        () => '0.2.2',
        undefined,
        'latest',
        'http://localhost:8080/api/updates/linux-x64',
      )

      const checked = await coordinator.check(true)
      expect(checked).toEqual({ phase: 'available', version: '0.2.3' })

      const downloaded = await coordinator.download('0.2.3')
      expect(downloaded).toEqual({ phase: 'ready', version: '0.2.3' })

      await coordinator.install('0.2.3')
      expect(revealed).toEqual([join(dir, 'tpcowork-0.2.3-linux-x64-unsigned.deb')])
      expect(readFileSync(revealed[0]!)).toEqual(debBytes)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a Linux .deb when SHA-512 does not match', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-linux-deb-bad-'))
    try {
      const yaml = 'version: 0.2.3\npath: tpcowork-0.2.3.deb\nsha512: invalidDigest==\n'
      const fakeFetch: typeof fetch = vi.fn(async (input) => {
        if (String(input).endsWith('/latest-linux.yml')) return new Response(yaml, { status: 200 })
        return new Response(Buffer.from('corrupted'), { status: 200 })
      })
      const updater = new LinuxDebUpdater(() => '0.2.2', () => dir, () => {}, undefined, fakeFetch)
      updater.setFeedURL({ provider: 'generic', url: 'http://localhost:8080/api/updates/linux-x64', channel: 'latest' })
      await updater.checkForUpdates()
      await expect(updater.downloadUpdate()).rejects.toThrow(/SHA-512/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
