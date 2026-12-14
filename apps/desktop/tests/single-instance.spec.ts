import { describe, expect, it, vi } from 'vitest'
import { claimDesktopSingleInstance, type DesktopSingleInstanceApplication } from '../src/single-instance.ts'

describe('desktop single-instance ownership', () => {
  it('quits a second process without registering lifecycle work', () => {
    const quit = vi.fn()
    const on = vi.fn()
    const application = {
      requestSingleInstanceLock: () => false,
      quit,
      on,
    } satisfies DesktopSingleInstanceApplication

    expect(claimDesktopSingleInstance(application, vi.fn())).toBe(false)
    expect(quit).toHaveBeenCalledOnce()
    expect(on).not.toHaveBeenCalled()
  })

  it('routes a later launch with its commandLine arguments to the primary process', () => {
    let secondInstance: ((event: unknown, commandLine?: readonly string[]) => void) | undefined
    const onSecondInstance = vi.fn()
    const application = {
      requestSingleInstanceLock: () => true,
      quit: vi.fn(),
      on: vi.fn((_event: 'second-instance', listener: (event: unknown, commandLine?: readonly string[]) => void) => {
        secondInstance = listener
      }),
    } satisfies DesktopSingleInstanceApplication

    expect(claimDesktopSingleInstance(application, onSecondInstance)).toBe(true)
    secondInstance?.({}, ['tp-cowork', 'dsh://open'])
    secondInstance?.({})
    expect(onSecondInstance).toHaveBeenNthCalledWith(1, ['tp-cowork', 'dsh://open'])
    expect(onSecondInstance).toHaveBeenNthCalledWith(2, [])
  })
})
