// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getCombinedDiffViewportMonitor } from './use-combined-diff-lsp-viewport-gate'

function stubRect(el: HTMLElement, top: number, bottom: number): void {
  const height = Math.max(0, bottom - top)
  el.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: top, width: 800, height })
}

describe('CombinedDiffViewportStationaryMonitor', () => {
  afterEach(() => {
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('debounces new activations during scroll while keeping visible active sections open until offscreen', () => {
    vi.useFakeTimers()
    const viewport = document.createElement('div')
    viewport.setAttribute('data-combined-diff-viewport', '')
    const sectionA = document.createElement('div')
    const sectionB = document.createElement('div')
    viewport.append(sectionA, sectionB)
    document.body.append(viewport)

    stubRect(viewport, 0, 500)
    stubRect(sectionA, 80, 320)
    stubRect(sectionB, 700, 950)

    const monitor = getCombinedDiffViewportMonitor(viewport)
    const transitionsA: boolean[] = []
    const transitionsB: boolean[] = []

    const unsubA = monitor.register(sectionA, (next) => transitionsA.push(next))
    const unsubB = monitor.register(sectionB, (next) => transitionsB.push(next))

    // Neither section activates while scrolling has not settled.
    viewport.dispatchEvent(new Event('scroll'))
    expect(transitionsA).toEqual([false])
    expect(transitionsB).toEqual([false])

    // Once stationary, visible sectionA activates; offscreen sectionB stays inactive.
    vi.runAllTimers()
    expect(transitionsA).toEqual([false, true])
    expect(transitionsB).toEqual([false])

    // Scrolling while sectionA remains in viewport must NOT close/reopen sectionA (B4),
    // and newly visible sectionB waits until scrolling settles.
    stubRect(sectionA, 20, 260)
    stubRect(sectionB, 300, 540)
    viewport.dispatchEvent(new Event('scroll'))
    expect(transitionsA).toEqual([false, true])
    expect(transitionsB).toEqual([false])

    vi.runAllTimers()
    expect(transitionsA).toEqual([false, true])
    expect(transitionsB).toEqual([false, true])

    // Scrolling sectionA completely outside the viewport deactivates it immediately on scroll.
    stubRect(sectionA, -300, -40)
    viewport.dispatchEvent(new Event('scroll'))
    expect(transitionsA).toEqual([false, true, false])
    expect(transitionsB).toEqual([false, true])

    unsubA()
    unsubB()
  })
})
