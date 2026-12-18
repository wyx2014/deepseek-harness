// @vitest-environment jsdom

import { act, cleanup, render, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { SlotTestRuntime, makeTranslate, stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import type { PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { apply as applyConversation, inject as injectConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { apply as applyChat, inject as injectChat, type RunningStatusOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { CHAT_SETTINGS_NAMESPACE, type ChatSettings } from '../src/chat-settings.ts'
import { DefaultRunningStatus, RunningStatus } from '../src/client/chat/RunningStatus.tsx'
import { NS, zh } from '../src/client/locale.ts'

const t = makeTranslate(zh, commonZh)
const SID = SessionId('s-run')

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

type RunningStatusRenderSlot = PropsRenderSlots<'conversation.chat.running-status'>['renderSlot']

function statusHarness(startTime?: number) {
  const defaultProps = { t } as unknown as Parameters<typeof DefaultRunningStatus>[0]
  const renderSlot = ((key: string, owner: RunningStatusOwnerProps) => {
    if (key !== 'conversation.chat.running-status') throw new Error(`Unexpected slot: ${key}`)
    return <DefaultRunningStatus {...defaultProps} startTime={owner.startTime} />
  }) as RunningStatusRenderSlot
  const view = render(<RunningStatus startTime={startTime} renderSlot={renderSlot} />)
  return {
    ...view,
    content: () => view.container.querySelector('[data-chat-running] [data-shimmer="true"]'),
    set: (nextStartTime?: number) => { view.rerender(<RunningStatus startTime={nextStartTime} renderSlot={renderSlot} />) },
  }
}

function AppRoot({ renderSlot }: PropsRenderSlots<'main'>) {
  return <>{renderSlot('main', {}, { entryKey: 'conversation' })}</>
}

async function slotBench(language: 'zh' | 'en' = 'zh', startTime?: number) {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  Object.defineProperty(document, 'fonts', { configurable: true, value: new EventTarget() })
  const runtime = await SlotTestRuntime.create()
  onTestFinished(() => runtime.dispose())
  const chatSettings = stubConfigForm<ChatSettings>()
  runtime.ctx.provide('configForms', {
    developerTools: { enabled: createSnapshotStore(true) },
    get: (namespace: string) => namespace === CHAT_SETTINGS_NAMESPACE ? chatSettings.scope : stubConfigForm().scope,
  } as never)
  runtime.ctx.provide('layout', { openRightbar: () => {}, closeRightbar: () => {} } as never)
  runtime.ctx.provide('sidebarRight', { openResource: () => {}, openTab: () => {} } as never)
  runtime.ctx.provide('sidebarRightTabs', {
    register: () => () => {}, get: () => ({}), subscribe: () => () => {},
  } as never)
  runtime.ctx.provide('resources', { register: () => () => {} } as never)
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: async (_workspaceId: WorkspaceId, beforeOpen: (id: SessionId) => void) => { beforeOpen(SID) },
    openSession: () => {},
  } as never)
  runtime.remote.provideNamespaces({
    session: { openWorkspacePath: async () => ({ ok: true, value: { opened: true } }) },
  })
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  locale.register('common', { en: commonEn, zh: commonZh })
  runtime.slots.installLocale(locale)
  await runtime.sessions.add({
    id: SID,
    summary: { title: 'R', displayTitle: 'R', cwd: '/w' },
    events: startTime === undefined ? [] : [{
      type: 'event',
      event: { type: 'turn/start', seq: SessionSeq(1), time: startTime, data: { turn: 1 } },
    }],
    snapshot: { running: true },
  })
  await runtime.sessions.retainFor(runtime.ctx, SID, { source: 'mainView' }).ready
  await runtime.root.declare({ 'main': { kind: 'keyed', scope: 'root' } }, AppRoot)
  await runtime.mount({ inject: [...injectConversation], apply: applyConversation })
  await runtime.mount({ inject: [...injectChat], apply: applyChat })
  locale.setLocale(language)
  const view = runtime.renderRoot()
  return { runtime, view }
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(5_000) })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('RunningStatus', () => {
  it('waits for an open Turn start before allocating its clock', () => {
    const view = statusHarness()
    expect(view.content()?.textContent).toBe('深度求索中')
    expect(vi.getTimerCount()).toBe(0)
    view.set(1_000)
    expect(view.content()?.textContent).toMatch(/^深度求索中，用时 \d+秒 ···$/)
    expect(view.container.querySelectorAll('[data-shimmer="true"]')).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(1)
    view.set()
    expect(view.content()?.textContent).toBe('深度求索中')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the indicator mounted while a continuous run moves to the next Turn', () => {
    const view = statusHarness(1_000)
    const content = view.content()
    const status = view.getByRole('status')
    const initialText = content?.textContent
    act(() => { vi.advanceTimersByTime(2_000) })
    expect(content?.textContent).toMatch(/^深度求索中，用时 \d+秒 ···$/)
    expect(content?.textContent).not.toBe(initialText)
    view.set(7_000)
    expect(view.content()).toBe(content)
    expect(content?.textContent).toMatch(/^深度求索中，用时 \d+秒 ···$/)
    expect(vi.getTimerCount()).toBe(1)
    const nextTurnText = content?.textContent
    act(() => { vi.advanceTimersByTime(2_000) })
    expect(content?.textContent).toMatch(/^深度求索中，用时 \d+秒 ···$/)
    expect(content?.textContent).not.toBe(nextTurnText)
    expect(view.getByRole('status')).toBe(status)
    expect(status.textContent).toBe('深度求索中')
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the duration nonnegative when the start is ahead of the local clock', () => {
    const view = statusHarness(6_000)
    expect(view.content()?.textContent).toMatch(/^深度求索中，用时 \d+秒 ···$/)
    expect(view.content()?.textContent).not.toContain('-')
    act(() => { vi.advanceTimersByTime(3_000) })
    expect(view.content()?.textContent).toMatch(/^深度求索中，用时 \d+秒 ···$/)
    expect(view.content()?.textContent).not.toContain('-')
  })

  it.each([
    { language: 'zh' as const, idleText: '深度求索中', timedPattern: /^深度求索中，用时 \d+秒 ···$/ },
    { language: 'en' as const, idleText: 'Deep diving', timedPattern: /^Deep diving for \d+s ···$/ },
  ])('renders the default slot entry at priority 100 inside the contents anchor ($language)', async ({ language, idleText, timedPattern }) => {
    const b = await slotBench(language)
    const entries = b.runtime.slots.entries('conversation.chat.running-status')
    expect(entries).toHaveLength(1)
    expect(entries[0]?.options.priority).toBe(100)
    expect(entries[0]?.locale).toBe(NS)

    const running = b.view.container.querySelector('[data-chat-running]')!
    expect(running).not.toBeNull()
    const slotAnchor = running.querySelector<HTMLElement>('[data-slot="conversation.chat.running-status"]')
    expect(slotAnchor?.tagName).toBe('DIV')
    expect(slotAnchor?.style.display).toBe('contents')
    expect(within(running as HTMLElement).getByRole('status').textContent).toBe(idleText)
    expect(running.querySelector('[data-shimmer="true"]')?.textContent).toBe(idleText)

    await b.runtime.sessions.appendEvent(SID, {
      type: 'event',
      event: { type: 'turn/start', seq: SessionSeq(1), time: 1_000, data: { turn: 1 } },
    })
    const shimmer = running.querySelector('[data-shimmer="true"]')!
    const firstTimed = shimmer.textContent
    expect(firstTimed).toMatch(timedPattern)
    act(() => { vi.advanceTimersByTime(1_000) })
    expect(shimmer.textContent).toMatch(timedPattern)
    expect(shimmer.textContent).not.toBe(firstTimed)
  })

  it('lets a lower-priority plugin replace both the icon and text while preserving the shell, divider, and content container', async () => {
    const b = await slotBench('zh')
    const running = b.view.container.querySelector('[data-chat-running]')!
    const divider = running.firstElementChild as HTMLElement
    const contentContainer = running.lastElementChild as HTMLElement
    expect(running.children).toHaveLength(2)
    expect(divider.getAttribute('aria-hidden')).toBe('true')
    const icon = contentContainer.querySelector('svg')?.parentElement
    expect(icon?.getAttribute('aria-hidden')).toBe('true')
    expect(contentContainer.querySelector('[data-shimmer="true"]')?.textContent).toBe('深度求索中')

    function CustomStatus({ startTime }: PropsRuntime<'conversation.chat.running-status'>) {
      return (
        <>
          <span data-testid="custom-icon" aria-hidden="true">*</span>
          <span data-testid="custom-status">custom:{startTime ?? 'none'}</span>
        </>
      )
    }

    const plugin = await b.runtime.mount({
      inject: ['slots'],
      apply: (ctx) => {
        ctx.slots.inject('conversation.chat.running-status', () => ctx.slots.register({
          name: 'conversation.chat.running-status',
          priority: 50,
        }, CustomStatus))
      },
    })

    const customIcon = b.view.getByTestId('custom-icon')
    const customStatus = b.view.getByTestId('custom-status')
    expect(customIcon.textContent).toBe('*')
    expect(customStatus.textContent).toBe('custom:none')
    expect(running.querySelector('svg')).toBeNull()
    expect(running.querySelector('[data-shimmer="true"]')).toBeNull()
    expect(within(running as HTMLElement).queryByRole('status')).toBeNull()
    expect(running.children).toHaveLength(2)
    expect(running.firstElementChild).toBe(divider)
    expect(running.lastElementChild).toBe(contentContainer)
    expect(contentContainer.contains(customIcon)).toBe(true)
    expect(contentContainer.contains(customStatus)).toBe(true)

    await b.runtime.sessions.appendEvent(SID, {
      type: 'event',
      event: { type: 'turn/start', seq: SessionSeq(1), time: 1_000, data: { turn: 1 } },
    })
    expect(b.view.getByTestId('custom-status').textContent).toBe('custom:1000')

    await plugin.dispose()
    expect(b.view.queryByTestId('custom-icon')).toBeNull()
    expect(b.view.queryByTestId('custom-status')).toBeNull()
    expect(contentContainer.querySelector('svg')?.parentElement?.getAttribute('aria-hidden')).toBe('true')
    expect(contentContainer.querySelector('[data-shimmer="true"]')?.textContent).toMatch(/^深度求索中，用时 \d+秒 ···$/)
    expect(within(running as HTMLElement).getByRole('status').textContent).toBe('深度求索中')
  })
})
