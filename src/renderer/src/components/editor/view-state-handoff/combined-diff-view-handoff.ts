import { useEffect, useLayoutEffect, useRef } from 'react'
import type React from 'react'
import type { VirtualizedScrollAnchor } from '@/lib/list-interaction/virtualized-scrolling/useVirtualizedScrollAnchor'
import {
  TAB_VIEW_STATE_LIMITS,
  type CombinedDiffTabViewAnchor
} from '../../../../../shared/window-ownership/tab-view-state-handoff'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { DiffSection } from '../diff/sections/diff-section-types'
import {
  rememberCombinedDiffView,
  type CombinedDiffViewLease
} from '../combined-diff/remember-view/combined-diff-view-cache'
import type { CombinedDiffScrollAnchors } from '../combined-diff/scroll-viewport/use-combined-diff-scroll-anchors'
import { registerLiveEditorView } from './live-editor-view-registry'
import { buildTabViewContentKey, resolveTabDisplayForFile } from './tab-view-state-content-key'
import {
  consumeTabViewStateHandoff,
  discardTabViewStateHandoff,
  peekTabViewStateHandoff,
  subscribeTabViewStateHandoff
} from './tab-view-state-handoff-store'

export function buildCombinedDiffLiveAnchor(params: {
  readonly sections: readonly DiffSection[]
  readonly scrollAnchor: VirtualizedScrollAnchor
  readonly scrollTop: number
}): CombinedDiffTabViewAnchor | null {
  const { sections, scrollAnchor, scrollTop } = params
  const sectionKey = scrollAnchor?.key ?? sections[0]?.key
  if (!sectionKey) {
    return null
  }
  let collapsed: CombinedDiffTabViewAnchor['collapsed']
  if (sections.length > 0) {
    const collapsedCount = sections.filter((section) => section.collapsed).length
    const defaultCollapsed = collapsedCount > sections.length / 2
    const overrideKeys: string[] = []
    for (const section of sections) {
      if (overrideKeys.length >= TAB_VIEW_STATE_LIMITS.maxCollapsedOverrides) {
        break
      }
      if (section.collapsed !== defaultCollapsed) {
        overrideKeys.push(section.key)
      }
    }
    collapsed = { defaultCollapsed, overrideKeys }
  }
  return {
    kind: 'combined-diff',
    sectionKey,
    ...(scrollAnchor?.fallbackKeys?.length ? { fallbackKeys: scrollAnchor.fallbackKeys } : {}),
    sectionOffset: Math.max(0, scrollAnchor?.offset ?? 0),
    scrollTop: Number.isFinite(scrollTop) && scrollTop >= 0 ? scrollTop : 0,
    ...(collapsed ? { collapsed } : {})
  }
}

export function resolveCombinedDiffAnchorTarget(
  sections: readonly DiffSection[],
  anchor: CombinedDiffTabViewAnchor,
  baselineScrollTop?: number
): { readonly scrollAnchor: VirtualizedScrollAnchor; readonly scrollTop: number } {
  const keySet = new Set(sections.map((section) => section.key))
  const candidates = [anchor.sectionKey, ...(anchor.fallbackKeys ?? [])]
  const matchedKey = candidates.find((key) => keySet.has(key))
  const scrollTop = anchor.scrollTop
  if (!matchedKey) {
    return { scrollAnchor: null, scrollTop }
  }
  const fallbackKeys = (anchor.fallbackKeys ?? []).filter(
    (key) => key !== matchedKey && keySet.has(key)
  )
  return {
    scrollAnchor: {
      key: matchedKey,
      offset: matchedKey === anchor.sectionKey ? Math.max(0, anchor.sectionOffset) : 0,
      fallbackKeys,
      scrollTop: baselineScrollTop ?? scrollTop
    },
    scrollTop
  }
}

export type PendingCombinedDiffHandoffRestore = {
  readonly anchor: NonNullable<VirtualizedScrollAnchor>
  retries: number
}

export function useCombinedDiffViewStateHandoff(params: {
  readonly file: OpenFile
  readonly viewStateScopeId: string | undefined
  readonly sections: readonly DiffSection[]
  readonly sectionsRef: React.RefObject<DiffSection[]>
  readonly setSections: React.Dispatch<React.SetStateAction<DiffSection[]>>
  readonly anchors: CombinedDiffScrollAnchors
  readonly scrollContainerRef: React.RefObject<HTMLDivElement | null>
  readonly scrollAnchorRef: React.RefObject<VirtualizedScrollAnchor>
  readonly latestDomScrollAnchorRef: React.RefObject<VirtualizedScrollAnchor>
  readonly scrollOffsetRef: React.RefObject<number>
  readonly memoryLeaseRef: React.RefObject<CombinedDiffViewLease | null>
  readonly hasDirectScrollInput: () => boolean
  readonly setClampRestoreCount: React.Dispatch<React.SetStateAction<number>>
  readonly handoffRestoreTargetRef?: React.RefObject<PendingCombinedDiffHandoffRestore | null>
  readonly onHandoffRestoreArmed?: () => void
}): void {
  const {
    file,
    viewStateScopeId,
    sections,
    sectionsRef,
    setSections,
    anchors,
    scrollContainerRef,
    scrollAnchorRef,
    latestDomScrollAnchorRef,
    scrollOffsetRef,
    memoryLeaseRef,
    hasDirectScrollInput,
    setClampRestoreCount,
    handoffRestoreTargetRef,
    onHandoffRestoreArmed
  } = params
  const tabId = viewStateScopeId ?? file.id
  const anchorsRef = useRef(anchors)
  useLayoutEffect(() => {
    anchorsRef.current = anchors
  }, [anchors])

  useLayoutEffect(() => {
    return registerLiveEditorView(file.id, tabId, () => {
      anchorsRef.current.recordDomScrollAnchor()
      const scrollTop = scrollContainerRef.current?.scrollTop ?? scrollOffsetRef.current ?? 0
      const combined = buildCombinedDiffLiveAnchor({
        sections: sectionsRef.current,
        scrollAnchor: latestDomScrollAnchorRef.current ?? scrollAnchorRef.current,
        scrollTop
      })
      return combined ? { kind: 'combined-diff', mode: 'combined-diff', anchor: combined } : null
    })
  }, [
    file.id,
    tabId,
    latestDomScrollAnchorRef,
    scrollAnchorRef,
    scrollContainerRef,
    scrollOffsetRef,
    sectionsRef
  ])

  const sectionCount = sections.length
  useEffect(() => {
    if (sectionCount === 0) {
      return
    }
    const state = useAppStore.getState()
    const display = resolveTabDisplayForFile(state, file, tabId)
    const contentKey = buildTabViewContentKey(file)
    let applied = false

    const tryApply = (): void => {
      if (applied) {
        return
      }
      if (hasDirectScrollInput()) {
        if (handoffRestoreTargetRef) {
          handoffRestoreTargetRef.current = null
        }
        discardTabViewStateHandoff(display, tabId)
        return
      }
      const slot = peekTabViewStateHandoff(display, tabId, contentKey)
      if (!slot || slot === 'querying') {
        return
      }
      if (!slot.entry.anchor) {
        if (slot.entry.mode === 'combined-diff') {
          applied = true
          consumeTabViewStateHandoff(display, tabId, slot.transferId, slot.seq)
        }
        return
      }
      if (slot.entry.anchor.kind !== 'combined-diff') {
        return
      }
      applied = true
      const combined = slot.entry.anchor
      // Apply collapsed overrides strictly to this viewer's sections; never mutate global combinedDiffViewPreferences.
      if (combined.collapsed) {
        const { defaultCollapsed, overrideKeys } = combined.collapsed
        const overrides = new Set(overrideKeys)
        setSections((prev) =>
          prev.map((section) => {
            const nextCollapsed = overrides.has(section.key) ? !defaultCollapsed : defaultCollapsed
            return section.collapsed !== nextCollapsed
              ? { ...section, collapsed: nextCollapsed }
              : section
          })
        )
      }
      // Seed scrollAnchor.scrollTop with the target viewport's actual scrollTop so useVirtualizedScrollAnchor does not misclassify an empty target (0) as user scroll.
      const baselineScrollTop = scrollContainerRef.current?.scrollTop ?? 0
      const resolved = resolveCombinedDiffAnchorTarget(
        sectionsRef.current,
        combined,
        baselineScrollTop
      )
      scrollAnchorRef.current = resolved.scrollAnchor
      latestDomScrollAnchorRef.current = resolved.scrollAnchor
      scrollOffsetRef.current = resolved.scrollTop
      if (handoffRestoreTargetRef) {
        handoffRestoreTargetRef.current = resolved.scrollAnchor
          ? { anchor: resolved.scrollAnchor, retries: 0 }
          : null
        if (resolved.scrollAnchor) {
          onHandoffRestoreArmed?.()
        }
      }
      rememberCombinedDiffView(memoryLeaseRef.current, {
        scrollAnchor: resolved.scrollAnchor
          ? { ...resolved.scrollAnchor, scrollTop: resolved.scrollTop }
          : undefined,
        scrollTop: resolved.scrollTop
      })
      setClampRestoreCount((count) => count + 1)
      consumeTabViewStateHandoff(display, tabId, slot.transferId, slot.seq)
    }

    tryApply()
    return subscribeTabViewStateHandoff(display, tabId, tryApply)
  }, [
    file,
    tabId,
    sectionCount,
    hasDirectScrollInput,
    latestDomScrollAnchorRef,
    memoryLeaseRef,
    scrollAnchorRef,
    scrollContainerRef,
    scrollOffsetRef,
    sectionsRef,
    setClampRestoreCount,
    setSections,
    handoffRestoreTargetRef,
    onHandoffRestoreArmed
  ])
}
