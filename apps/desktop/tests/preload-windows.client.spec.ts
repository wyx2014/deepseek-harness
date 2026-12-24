// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { syncWindowsAppearance } from '../src/preload-windows.ts'

const send = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcRenderer: { send } }))
vi.mock('../src/preload-menu.ts', () => ({ installWindowsMenu: () => ({ update: vi.fn(), dispose: vi.fn() }) }))

function mockCanvas2d(pixelFor: (fillStyle: string) => readonly [number, number, number, number]): void {
  const context = {
    fillStyle: '', clearRect: vi.fn(), fillRect: vi.fn(),
    getImageData: () => ({ data: new Uint8ClampedArray(pixelFor(context.fillStyle)) }),
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
}

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'))
  document.documentElement.removeAttribute('data-windows-titlebar')
  document.documentElement.removeAttribute('data-windows-titlebar-immersive')
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.removeAttribute('data-ds-theme-source')
  document.documentElement.className = ''
  document.documentElement.style.cssText = ''
  document.documentElement.lang = 'en'
  document.body.removeAttribute('data-ds-dark-theme')
  document.body.style.cssText = ''
  vi.restoreAllMocks()
  send.mockClear()
})

it.each(['darwin'] as const)('does not install Windows controls on %s', (platform) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
  syncWindowsAppearance()
  expect(document.documentElement.hasAttribute('data-windows-titlebar')).toBe(false)
  expect(send).not.toHaveBeenCalled()
})

it.each(['win32', 'linux'] as const)('synchronizes language and palette changes and stops observing a closed document on %s', async (platform) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
  vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading')
  vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(() => ({
    backgroundColor: document.body.hasAttribute('data-ds-dark-theme') ? 'oklch(0.2 0 0)' : 'hsl(0 0% 100%)',
    color: 'black',
  }) as CSSStyleDeclaration)
  mockCanvas2d(fillStyle => (fillStyle === 'black'
    ? [0, 0, 0, 255] : fillStyle.startsWith('oklch') ? [27, 27, 28, 255] : [255, 255, 255, 255]))
  document.documentElement.lang = 'en'
  syncWindowsAppearance()
  expect(send).not.toHaveBeenCalled()
  expect(document.documentElement.hasAttribute('data-windows-titlebar')).toBe(true)
  window.dispatchEvent(new Event('DOMContentLoaded'))
  expect(document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-height')).toBe('40px')
  expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(255, 255, 255, 1)', 'rgba(0, 0, 0, 1)')
  document.documentElement.lang = 'zh-CN'
  document.body.setAttribute('data-ds-dark-theme', '')
  await vi.waitFor(() => { expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'zh-CN', 'rgba(27, 27, 28, 1)', 'rgba(0, 0, 0, 1)') })
  window.dispatchEvent(new Event('pagehide'))
  send.mockClear()
  document.documentElement.lang = 'en'
  await new Promise<void>((resolve) => { queueMicrotask(resolve) })
  expect(send).not.toHaveBeenCalled()
})

it.each(['win32', 'linux'] as const)('applies immersive overlay overrides, reacts to theme changes, and restores sidebar fallbacks on %s', async (platform) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
  vi.spyOn(document, 'readyState', 'get').mockReturnValue('complete')
  const pixels = new Map<string, readonly [number, number, number, number]>([
    ['rgb(249, 250, 251)', [249, 250, 251, 255]],
    ['rgb(27, 27, 28)', [27, 27, 28, 255]],
    ['rgb(15, 17, 21)', [15, 17, 21, 255]],
    ['rgb(255, 255, 255)', [255, 255, 255, 255]],
    ['rgb(32, 36, 44)', [32, 36, 44, 255]],
    ['rgb(240, 244, 248)', [240, 244, 248, 255]],
    ['rgba(0, 0, 0, 0)', [0, 0, 0, 0]],
    ['#101216', [16, 18, 22, 255]],
    ['#d8dee9', [216, 222, 233, 255]],
  ])
  vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(() => {
    const root = document.documentElement
    const dark = document.body.hasAttribute('data-ds-dark-theme')
      || root.getAttribute('data-theme') === 'dark'
      || root.classList.contains('dark')
      || root.getAttribute('data-ds-theme-source') === 'dark'
    const immersive = root.hasAttribute('data-windows-titlebar-immersive')
    const inlineBg = root.style.getPropertyValue('--dsh-windows-titlebar-overlay-bg').trim()
    const inlineFg = root.style.getPropertyValue('--dsh-windows-titlebar-overlay-fg').trim()
    const backgroundColor = inlineBg !== ''
      ? inlineBg
      : immersive
        ? 'rgba(0, 0, 0, 0)'
        : dark ? 'rgb(27, 27, 28)' : 'rgb(249, 250, 251)'
    const color = inlineFg !== ''
      ? inlineFg
      : immersive
        ? dark ? 'rgb(240, 244, 248)' : 'rgb(32, 36, 44)'
        : dark ? 'rgb(255, 255, 255)' : 'rgb(15, 17, 21)'
    return { backgroundColor, color } as CSSStyleDeclaration
  })
  mockCanvas2d(fillStyle => pixels.get(fillStyle) ?? [0, 0, 0, 255])
  document.documentElement.lang = 'en'
  syncWindowsAppearance()
  const probe = document.body.querySelector('span')!
  expect(probe.style.cssText).toContain('background-color: var(--dsh-windows-titlebar-overlay-bg, var(--dsw-specific-sidebar-fill))')
  expect(probe.style.cssText).toContain('color: var(--dsh-windows-titlebar-overlay-fg, var(--dsw-alias-label-primary))')
  expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(249, 250, 251, 1)', 'rgba(15, 17, 21, 1)')

  document.documentElement.setAttribute('data-windows-titlebar-immersive', '')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(0, 0, 0, 0)', 'rgba(32, 36, 44, 1)')
  })

  document.documentElement.setAttribute('data-theme', 'dark')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(0, 0, 0, 0)', 'rgba(240, 244, 248, 1)')
  })

  document.documentElement.setAttribute('data-theme', 'light')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(0, 0, 0, 0)', 'rgba(32, 36, 44, 1)')
  })

  document.documentElement.classList.add('dark')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(0, 0, 0, 0)', 'rgba(240, 244, 248, 1)')
  })
  document.documentElement.classList.remove('dark')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(0, 0, 0, 0)', 'rgba(32, 36, 44, 1)')
  })

  document.documentElement.setAttribute('data-ds-theme-source', 'dark')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(0, 0, 0, 0)', 'rgba(240, 244, 248, 1)')
  })
  document.documentElement.removeAttribute('data-ds-theme-source')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(0, 0, 0, 0)', 'rgba(32, 36, 44, 1)')
  })

  document.documentElement.style.setProperty('--dsh-windows-titlebar-overlay-bg', '#101216')
  document.documentElement.style.setProperty('--dsh-windows-titlebar-overlay-fg', '#d8dee9')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(16, 18, 22, 1)', 'rgba(216, 222, 233, 1)')
  })

  document.documentElement.style.removeProperty('--dsh-windows-titlebar-overlay-bg')
  document.documentElement.style.removeProperty('--dsh-windows-titlebar-overlay-fg')
  document.body.setAttribute('data-ds-dark-theme', '')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(0, 0, 0, 0)', 'rgba(240, 244, 248, 1)')
  })

  document.documentElement.removeAttribute('data-windows-titlebar-immersive')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(27, 27, 28, 1)', 'rgba(255, 255, 255, 1)')
  })

  document.body.removeAttribute('data-ds-dark-theme')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(249, 250, 251, 1)', 'rgba(15, 17, 21, 1)')
  })
})
