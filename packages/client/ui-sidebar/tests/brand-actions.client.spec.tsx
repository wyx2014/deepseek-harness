// @vitest-environment jsdom
/** Integration coverage for the `sidebar.brand.actions` list slot through the production slot renderer. */
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { cleanup, fireEvent, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, inject } from '../src/client/index.ts'

const runtimes = new Set<SlotTestRuntime>()

afterEach(async () => {
  try {
    for (const runtime of runtimes) await runtime.dispose()
  } finally {
    runtimes.clear()
    cleanup()
  }
})

async function bench() {
  const runtime = await SlotTestRuntime.create()
  runtimes.add(runtime)
  const startSession = vi.fn()
  runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) } as never)
  runtime.ctx.provide('layout', { toggleSidebar: vi.fn(), selectPanel: vi.fn() })
  runtime.ctx.provide('uiWorkspace', { startSession } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  locale.register('common', { zh: commonZh, en: commonEn })
  locale.setLocale('en')
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  await runtime.declare({ sidebar: { kind: 'single', scope: 'root' } })
  await runtime.mount({ inject: [...inject], apply })
  return { runtime, startSession }
}

describe('sidebar.brand.actions slot', () => {
  it('mounts an unoccupied display:contents outlet directly in the logo row with no wrapper element', async () => {
    const { runtime } = await bench()
    const slot = runtime.renderSlot('sidebar', { collapsed: false, width: 280 })
    const logoRow = slot.container.querySelector('[data-window-drag]')
    expect(logoRow).not.toBeNull()
    const outlet = logoRow?.querySelector<HTMLElement>(':scope > [data-slot="sidebar.brand.actions"]')
    expect(outlet).not.toBeNull()
    expect(outlet?.style.display).toBe('contents')
    expect(outlet?.children).toHaveLength(0)
    // Direct children of logoRow: brand button, display:contents slot outlet, collapse toggle.
    expect(logoRow?.children).toHaveLength(3)
  })

  it('renders registered actions in ascending order, isolates clicks from brand New Session, and cleans up on dispose', async () => {
    const { runtime, startSession } = await bench()
    const slot = runtime.renderSlot('sidebar', { collapsed: false, width: 280 })
    const onFirst = vi.fn()
    const onSecond = vi.fn()

    const late = await runtime.mount({
      inject: ['slots'],
      apply(ctx: Context) {
        ctx.slots.inject('sidebar.brand.actions', () => ctx.slots.register(
          { name: 'sidebar.brand.actions', id: 'second', order: 20 },
          () => <button type="button" onClick={onSecond}>Second action</button>,
        ))
      },
    })
    const early = await runtime.mount({
      inject: ['slots'],
      apply(ctx: Context) {
        ctx.slots.inject('sidebar.brand.actions', () => ctx.slots.register(
          { name: 'sidebar.brand.actions', id: 'first', order: 10 },
          () => <button type="button" onClick={onFirst}>First action</button>,
        ))
      },
    })

    const outlet = slot.container.querySelector<HTMLElement>('[data-slot="sidebar.brand.actions"]')
    expect(outlet).not.toBeNull()
    await waitFor(() => {
      const labels = Array.from(outlet?.querySelectorAll('button') ?? [], button => button.textContent)
      expect(labels).toEqual(['First action', 'Second action'])
    })

    fireEvent.click(slot.view.getByRole('button', { name: 'First action' }))
    fireEvent.click(slot.view.getByRole('button', { name: 'Second action' }))
    expect(onFirst).toHaveBeenCalledOnce()
    expect(onSecond).toHaveBeenCalledOnce()
    expect(startSession).not.toHaveBeenCalled()

    await early.dispose()
    await waitFor(() => {
      const labels = Array.from(outlet?.querySelectorAll('button') ?? [], button => button.textContent)
      expect(labels).toEqual(['Second action'])
    })

    await late.dispose()
    await waitFor(() => {
      expect(outlet?.children).toHaveLength(0)
    })
  })

  it('omits brand actions when rendered cold-collapsed', async () => {
    const { runtime } = await bench()
    await runtime.mount({
      inject: ['slots'],
      apply(ctx: Context) {
        ctx.slots.inject('sidebar.brand.actions', () => ctx.slots.register(
          { name: 'sidebar.brand.actions', id: 'hot-skills', order: 10 },
          () => <button type="button">Hot skills</button>,
        ))
      },
    })

    const cold = runtime.renderSlot('sidebar', { collapsed: true, width: 56 })
    expect(cold.container.querySelector('[data-slot="sidebar.brand.actions"]')).toBeNull()
    expect(cold.view.queryByRole('button', { name: 'Hot skills' })).toBeNull()
  })

  it('unmounts brand actions after collapse settles and remounts them on expand', async () => {
    const { runtime } = await bench()
    await runtime.mount({
      inject: ['slots'],
      apply(ctx: Context) {
        ctx.slots.inject('sidebar.brand.actions', () => ctx.slots.register(
          { name: 'sidebar.brand.actions', id: 'hot-skills', order: 10 },
          () => <button type="button">Hot skills</button>,
        ))
      },
    })

    const live = runtime.renderSlot('sidebar', { collapsed: false, width: 280 })
    expect(await live.view.findByRole('button', { name: 'Hot skills' })).toBeTruthy()
    live.update({ collapsed: true, width: 56 })
    await waitFor(() => {
      expect(live.container.querySelector('[data-slot="sidebar.brand.actions"]')).toBeNull()
      expect(live.view.queryByRole('button', { name: 'Hot skills' })).toBeNull()
    })
    live.update({ collapsed: false, width: 280 })
    expect(await live.view.findByRole('button', { name: 'Hot skills' })).toBeTruthy()
  })
})
