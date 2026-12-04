import { useEffect, useState, type RefObject } from 'react'
import type { editor } from 'monaco-editor'
import { COMBINED_DIFF_VIEWPORT_SELECTOR } from './combined-diff-viewport'

export const COMBINED_DIFF_LSP_STATIONARY_DELAY_MS = 150

type SectionVisibilityListener = (isVisibleActive: boolean) => void

type RegisteredSectionEntry = {
  element: HTMLElement
  lastNotified: boolean
  listener: SectionVisibilityListener
}

function rectsIntersectVertically(
  viewportRect: DOMRectReadOnly,
  rowRect: DOMRectReadOnly
): boolean {
  if (viewportRect.height <= 0 || rowRect.height <= 0) {
    return false
  }
  return rowRect.bottom > viewportRect.top && rowRect.top < viewportRect.bottom
}

export class CombinedDiffViewportStationaryMonitor {
  private readonly sections = new Set<RegisteredSectionEntry>()
  private settleTimer: ReturnType<typeof setTimeout> | null = null
  private stationary = false
  private observedContentChild: Element | null = null
  private readonly resizeObserver: ResizeObserver | null

  constructor(private readonly viewportElement: HTMLElement) {
    this.viewportElement.addEventListener('scroll', this.handleScroll, { passive: true })
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.syncObservedContentChild()
        if (this.stationary) {
          this.evaluateVisibleSections(true)
        } else {
          this.evaluateVisibleSections(false)
          this.scheduleSettle()
        }
      })
      this.resizeObserver.observe(this.viewportElement)
      this.syncObservedContentChild()
    } else {
      this.resizeObserver = null
    }
    this.scheduleSettle()
  }

  register(element: HTMLElement, listener: SectionVisibilityListener): () => void {
    this.syncObservedContentChild()
    this.resizeObserver?.observe(element)
    const currentlyVisible =
      element.isConnected &&
      rectsIntersectVertically(
        this.viewportElement.getBoundingClientRect(),
        element.getBoundingClientRect()
      )
    const initial = this.stationary && currentlyVisible
    const entry: RegisteredSectionEntry = { element, lastNotified: initial, listener }
    this.sections.add(entry)
    listener(initial)
    if (!this.stationary && currentlyVisible && this.settleTimer === null) {
      this.scheduleSettle()
    }
    return () => {
      this.resizeObserver?.unobserve(element)
      this.sections.delete(entry)
      if (this.sections.size === 0) {
        this.dispose()
      }
    }
  }

  markFocusedElement(element: HTMLElement): void {
    if (!this.viewportElement.isConnected) {
      return
    }
    const viewportRect = this.viewportElement.getBoundingClientRect()
    for (const entry of this.sections) {
      if (
        entry.element === element &&
        !entry.lastNotified &&
        entry.element.isConnected &&
        rectsIntersectVertically(viewportRect, entry.element.getBoundingClientRect())
      ) {
        entry.lastNotified = true
        entry.listener(true)
      }
    }
  }

  private syncObservedContentChild(): void {
    if (!this.resizeObserver) {
      return
    }
    const child = this.viewportElement.firstElementChild
    if (child === this.observedContentChild) {
      return
    }
    if (this.observedContentChild) {
      this.resizeObserver.unobserve(this.observedContentChild)
    }
    this.observedContentChild = child
    if (child) {
      this.resizeObserver.observe(child)
    }
  }

  private readonly handleScroll = (): void => {
    this.stationary = false
    // Keep already-active sections open while visible; immediately deactivate sections that left the viewport.
    this.evaluateVisibleSections(false)
    this.scheduleSettle()
  }

  private scheduleSettle(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer)
    }
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null
      this.stationary = true
      this.evaluateVisibleSections(true)
    }, COMBINED_DIFF_LSP_STATIONARY_DELAY_MS)
  }

  private evaluateVisibleSections(allowNewActivation: boolean): void {
    if (!this.viewportElement.isConnected) {
      return
    }
    const viewportRect = this.viewportElement.getBoundingClientRect()
    for (const entry of this.sections) {
      const visible =
        entry.element.isConnected &&
        rectsIntersectVertically(viewportRect, entry.element.getBoundingClientRect())
      const next = visible ? (entry.lastNotified ? true : allowNewActivation) : false
      if (entry.lastNotified !== next) {
        entry.lastNotified = next
        entry.listener(next)
      }
    }
  }

  dispose(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer)
      this.settleTimer = null
    }
    this.viewportElement.removeEventListener('scroll', this.handleScroll)
    this.resizeObserver?.disconnect()
    this.observedContentChild = null
    monitorsByViewport.delete(this.viewportElement)
  }
}

const monitorsByViewport = new WeakMap<HTMLElement, CombinedDiffViewportStationaryMonitor>()

export function getCombinedDiffViewportMonitor(
  viewportElement: HTMLElement
): CombinedDiffViewportStationaryMonitor {
  let monitor = monitorsByViewport.get(viewportElement)
  if (!monitor) {
    monitor = new CombinedDiffViewportStationaryMonitor(viewportElement)
    monitorsByViewport.set(viewportElement, monitor)
  }
  return monitor
}

export function useCombinedDiffLspViewportGate(params: {
  containerRef: RefObject<HTMLElement | null>
  mountedDiffEditor: editor.IStandaloneDiffEditor | null
  enabled: boolean
  isSurfaceVisible?: boolean
}): boolean {
  const { containerRef, mountedDiffEditor, enabled, isSurfaceVisible = true } = params
  const [isVisibleStationary, setIsVisibleStationary] = useState(false)
  const [hasEditorFocus, setHasEditorFocus] = useState(false)

  useEffect(() => {
    if (!enabled || !isSurfaceVisible) {
      return
    }
    const element = containerRef.current
    if (!element) {
      return
    }
    const viewport = element.closest<HTMLElement>(COMBINED_DIFF_VIEWPORT_SELECTOR)
    if (viewport) {
      const unregister = getCombinedDiffViewportMonitor(viewport).register(
        element,
        setIsVisibleStationary
      )
      return () => {
        unregister()
        setIsVisibleStationary(false)
      }
    }
    const timer = setTimeout(() => {
      if (element.isConnected && element.getBoundingClientRect().height > 0) {
        setIsVisibleStationary(true)
      }
    }, COMBINED_DIFF_LSP_STATIONARY_DELAY_MS)
    return () => {
      clearTimeout(timer)
      setIsVisibleStationary(false)
    }
  }, [containerRef, enabled, isSurfaceVisible, mountedDiffEditor])

  useEffect(() => {
    if (!enabled || !mountedDiffEditor) {
      return
    }
    const original = mountedDiffEditor.getOriginalEditor()
    const modified = mountedDiffEditor.getModifiedEditor()
    const syncFocus = (): void => {
      const focused =
        original.hasTextFocus() ||
        original.hasWidgetFocus() ||
        modified.hasTextFocus() ||
        modified.hasWidgetFocus()
      setHasEditorFocus(focused)
      if (focused) {
        const element = containerRef.current
        const viewport = element?.closest<HTMLElement>(COMBINED_DIFF_VIEWPORT_SELECTOR)
        if (element && viewport) {
          getCombinedDiffViewportMonitor(viewport).markFocusedElement(element)
        }
      }
    }
    syncFocus()

    const subs = [
      original.onDidFocusEditorText(syncFocus),
      original.onDidFocusEditorWidget(syncFocus),
      original.onDidBlurEditorText(syncFocus),
      original.onDidBlurEditorWidget(syncFocus),
      modified.onDidFocusEditorText(syncFocus),
      modified.onDidFocusEditorWidget(syncFocus),
      modified.onDidBlurEditorText(syncFocus),
      modified.onDidBlurEditorWidget(syncFocus)
    ]
    return () => {
      for (const sub of subs) {
        sub.dispose()
      }
      setHasEditorFocus(false)
    }
  }, [containerRef, enabled, mountedDiffEditor])

  return (
    enabled &&
    isSurfaceVisible &&
    ((mountedDiffEditor !== null && hasEditorFocus) || isVisibleStationary)
  )
}
