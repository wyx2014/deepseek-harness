import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const electron = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const windows: FakeWindow[] = []
  class FakeWindow extends EventEmitter {
    readonly webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
    })
    readonly setMenuBarVisibility = vi.fn()
    readonly show = vi.fn()
    readonly focus = vi.fn()
    readonly destroy = vi.fn(() => { this.emit('closed') })
    isDestroyed = () => false
    readonly loadURL = vi.fn(async () => {
      this.emit('ready-to-show')
      this.emit('closed')
    })
    constructor(readonly options: { icon?: unknown }) {
      super()
      windows.push(this)
    }
  }
  return {
    windows,
    FakeWindow,
    createFromBuffer: vi.fn((buffer: Buffer) => ({
      bytes: buffer.length,
      isEmpty: () => buffer.length === 0,
      resize: (size: { width: number; height: number; quality: string }) => ({ bytes: buffer.length, ...size }),
    })),
  }
})

vi.mock('electron', () => ({
  BrowserWindow: electron.FakeWindow,
  nativeImage: { createFromBuffer: electron.createFromBuffer },
}))

import { aboutWindowHtml, showAboutWindow } from '../src/about-window.ts'

afterEach(() => {
  electron.windows.length = 0
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('aboutWindowHtml', () => {
  it('escapes copy and renders heading lines, note and button', () => {
    const html = aboutWindowHtml({ title: 'T', heading: ['A <b>', 'V1'], note: 'n & m', ok: 'OK' }, 'data:image/png;base64,AA', 'en')
    expect(html).toContain('A &lt;b&gt;<br>V1')
    expect(html).toContain('n &amp; m')
    expect(html).toContain('<img class="icon" src="data:image/png;base64,AA"')
    expect(html).toContain('>OK</button>')
  })

  it('omits the icon when none is readable', () => {
    expect(aboutWindowHtml({ title: 'T', heading: ['A'], note: '', ok: 'OK' }, undefined, 'en')).not.toContain('<img')
  })

  it('sets a scaled window icon on Linux when showing the notice window', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-about-icon-'))
    const iconPath = join(dir, 'icon.png')
    writeFileSync(iconPath, Buffer.from([137, 80, 78, 71]))
    try {
      vi.stubGlobal('process', { ...process, platform: 'linux' })
      await showAboutWindow(undefined, { title: 'T', heading: ['A'], note: '', ok: 'OK' }, iconPath, 'en')
      expect(electron.windows).toHaveLength(1)
      expect(electron.windows[0]!.options.icon).toEqual({ bytes: 4, width: 256, height: 256, quality: 'best' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
