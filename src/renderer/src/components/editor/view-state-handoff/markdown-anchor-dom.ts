import MarkdownHeadingSlugger from 'github-slugger'
import type {
  MarkdownTabViewAnchor,
  TabViewStateHandoffEntryV1
} from '../../../../../shared/window-ownership/tab-view-state-handoff'
import type { VirtualMarkdownPreviewNavigation } from '../markdown-preview/viewport/use-markdown-preview-navigation'
import { scrollTopCache, setWithLRU } from '../model-lifetime/retention/editor-view-state-cache'
import { computeMarkdownContentVersion } from './tab-view-state-content-key'

const INPUT_EVENTS = ['wheel', 'pointerdown', 'keydown'] as const

function collectHeadingsWithSlugs(root: HTMLElement): {
  readonly element: HTMLElement
  readonly baseSlug: string
  readonly occurrence: number
}[] {
  const headings = root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')
  const counts = new Map<string, number>()
  const result: { element: HTMLElement; baseSlug: string; occurrence: number }[] = []
  for (const heading of headings) {
    const slugger = new MarkdownHeadingSlugger()
    const baseSlug = slugger.slug(heading.textContent ?? '')
    if (!baseSlug) {
      continue
    }
    const occurrence = counts.get(baseSlug) ?? 0
    counts.set(baseSlug, occurrence + 1)
    result.push({ element: heading, baseSlug, occurrence })
  }
  return result
}

/** Capture topmost visible heading, source line, block offset, and scroll fraction from live DOM. */
export function captureMarkdownAnchorFromDom(
  container: HTMLElement | null,
  bodyEl: HTMLElement | null
): MarkdownTabViewAnchor | null {
  if (!container) {
    return null
  }
  const scrollTop = Math.max(0, container.scrollTop)
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)
  const scrollFraction = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0
  const containerTop = container.getBoundingClientRect().top

  let headingSlug: string | undefined
  let headingOccurrence: number | undefined
  let sourceLine: number | undefined
  let blockOffset: number | undefined

  const scopeEl = bodyEl ?? container
  for (const item of collectHeadingsWithSlugs(scopeEl)) {
    const rect = item.element.getBoundingClientRect()
    if (rect.top <= containerTop + 24) {
      headingSlug = item.baseSlug
      headingOccurrence = item.occurrence
    } else {
      break
    }
  }
  for (const block of scopeEl.querySelectorAll<HTMLElement>('[data-source-line]')) {
    const rect = block.getBoundingClientRect()
    if (rect.bottom > containerTop) {
      const line = Number(block.dataset.sourceLine)
      if (Number.isInteger(line) && line >= 1) {
        sourceLine = line
        blockOffset = containerTop - rect.top
      }
      break
    }
  }
  return {
    kind: 'markdown',
    ...(headingSlug !== undefined ? { headingSlug, headingOccurrence } : {}),
    ...(sourceLine !== undefined ? { sourceLine } : {}),
    ...(blockOffset !== undefined && Number.isFinite(blockOffset) ? { blockOffset } : {}),
    scrollFraction,
    scrollTop
  }
}

/**
 * Resolve target scrollTop from a Markdown handoff anchor.
 * On changed contentVersion, only verifiable heading matches restore; stale pixel/line offsets degrade safely.
 */
export function resolveMarkdownHandoffScrollTop(params: {
  readonly anchor: MarkdownTabViewAnchor
  readonly handoffContentVersion: string | undefined
  readonly currentContent: string
  readonly container: HTMLElement
  readonly bodyEl: HTMLElement | null
}): number | 'pending' | null {
  const { anchor, handoffContentVersion, currentContent, container, bodyEl } = params
  const currentVersion = computeMarkdownContentVersion(currentContent)
  const sameVersion =
    !handoffContentVersion || !currentVersion || handoffContentVersion === currentVersion
  const scopeEl = bodyEl ?? container
  const containerTop = container.getBoundingClientRect().top
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)

  const headingTarget = (): number | null => {
    if (!anchor.headingSlug) {
      return null
    }
    const matches = collectHeadingsWithSlugs(scopeEl).filter(
      (item) => item.baseSlug === anchor.headingSlug
    )
    if (matches.length === 0) {
      return null
    }
    const picked =
      matches.find((item) => item.occurrence === (anchor.headingOccurrence ?? 0)) ??
      (matches.length === 1 ? matches[0] : undefined)
    if (!picked) {
      return null
    }
    const rect = picked.element.getBoundingClientRect()
    return Math.max(0, container.scrollTop + rect.top - containerTop - 12)
  }

  if (!sameVersion) {
    const heading = headingTarget()
    if (heading !== null) {
      return heading
    }
    const hasHeadings = scopeEl.querySelector('h1, h2, h3, h4, h5, h6') !== null
    if (!hasHeadings && maxScroll === 0 && currentContent.trim().length > 0) {
      return 'pending'
    }
    return null
  }
  if (anchor.sourceLine !== undefined) {
    const block = scopeEl.querySelector<HTMLElement>(`[data-source-line="${anchor.sourceLine}"]`)
    if (block) {
      const rect = block.getBoundingClientRect()
      return Math.max(0, container.scrollTop + rect.top - containerTop + (anchor.blockOffset ?? 0))
    }
  }
  if (
    maxScroll === 0 &&
    (anchor.sourceLine !== undefined ||
      (anchor.scrollTop !== undefined && anchor.scrollTop > 0) ||
      (anchor.scrollFraction !== undefined && anchor.scrollFraction > 0) ||
      anchor.headingSlug !== undefined)
  ) {
    return 'pending'
  }
  if (anchor.scrollTop !== undefined && anchor.scrollTop > 0) {
    return anchor.scrollTop
  }
  if (anchor.scrollFraction !== undefined && anchor.scrollFraction > 0 && maxScroll > 0) {
    return anchor.scrollFraction * maxScroll
  }
  return headingTarget()
}

export function runBoundedMarkdownScrollRestore(
  container: HTMLElement,
  scrollCacheKey: string,
  computeTarget: () => number | 'pending' | null,
  onDone: () => void,
  onCancel?: () => void
): () => void {
  let cancelled = false
  let frameId = 0
  let attempts = 0
  const stop = (): void => {
    cancelled = true
    cancelAnimationFrame(frameId)
    for (const type of INPUT_EVENTS) {
      container.removeEventListener(type, onUserInput, { capture: true })
    }
  }
  const onUserInput = (): void => {
    stop()
    onCancel?.()
  }
  for (const type of INPUT_EVENTS) {
    container.addEventListener(type, onUserInput, { capture: true, passive: true })
  }
  const tryRestore = (): void => {
    if (cancelled) {
      return
    }
    const target = computeTarget()
    if (target === null) {
      stop()
      onDone()
      return
    }
    if (target === 'pending') {
      if (attempts >= 30) {
        stop()
        onDone()
        return
      }
      attempts += 1
      frameId = requestAnimationFrame(tryRestore)
      return
    }
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)
    if (maxScroll === 0 && target > 0) {
      if (attempts >= 30) {
        stop()
        onDone()
        return
      }
      attempts += 1
      frameId = requestAnimationFrame(tryRestore)
      return
    }
    container.scrollTop = Math.min(target, maxScroll)
    setWithLRU(scrollTopCache, scrollCacheKey, container.scrollTop)
    if ((maxScroll >= target && Math.abs(container.scrollTop - target) <= 1) || attempts >= 30) {
      stop()
      onDone()
      return
    }
    attempts += 1
    frameId = requestAnimationFrame(tryRestore)
  }
  tryRestore()
  return stop
}

export function attachMarkdownWaitInputCancel(
  container: HTMLElement | null,
  onInput: () => void
): () => void {
  if (!container) {
    return () => {}
  }
  for (const type of INPUT_EVENTS) {
    container.addEventListener(type, onInput, { capture: true, passive: true })
  }
  return () => {
    for (const type of INPUT_EVENTS) {
      container.removeEventListener(type, onInput, { capture: true })
    }
  }
}

export function applyLargeMarkdownPreviewHandoff(params: {
  readonly navigation: VirtualMarkdownPreviewNavigation
  readonly anchor: MarkdownTabViewAnchor
  readonly handoffContentVersion: string | undefined
  readonly currentContent: string
}): void {
  const { navigation, anchor, handoffContentVersion, currentContent } = params
  const sameVersion =
    !handoffContentVersion ||
    handoffContentVersion === computeMarkdownContentVersion(currentContent)
  const navHeading = (): boolean => {
    if (!anchor.headingSlug) {
      return false
    }
    const navAnchor =
      (anchor.headingOccurrence ?? 0) > 0
        ? `${anchor.headingSlug}-${anchor.headingOccurrence}`
        : anchor.headingSlug
    return navigation.anchor(navAnchor)
  }
  if (sameVersion) {
    const byLine = anchor.sourceLine !== undefined && navigation.sourceLine(anchor.sourceLine)
    if (!byLine) {
      navHeading()
    }
    return
  }
  navHeading()
}

export function matchMarkdownSurfaceSlot<T extends { readonly entry: TabViewStateHandoffEntryV1 }>(
  slot: T | 'querying' | null,
  expectedMode: 'markdown-preview' | 'markdown-rich'
) {
  if (!slot || slot === 'querying' || (slot.entry.mode && slot.entry.mode !== expectedMode)) {
    return { kind: 'skip' as const }
  }
  if (!slot.entry.anchor) {
    return { kind: 'mode-only' as const, slot }
  }
  return slot.entry.anchor.kind === 'markdown'
    ? { kind: 'anchor' as const, slot, anchor: slot.entry.anchor }
    : { kind: 'skip' as const }
}
