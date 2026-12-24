import type React from 'react'
import { useCallback, useRef, useState } from 'react'
import { act, render, renderHook } from '@testing-library/react'
import { vi } from 'vitest'
import type { WorkspaceIdentity } from '../../../../../shared/window-ownership/window-claim-types'
import type { GitStatusEntry } from '../../../../../shared/git/status/git-status-types'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { createProgrammaticScrollMarks } from '@/lib/list-interaction/virtualized-scrolling/programmatic-scroll-marks'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { useCombinedDiffSectionLoadRegistry } from '../combined-diff/load-sections/combined-diff-section-load-registry'
import {
  claimCombinedDiffView,
  clearCombinedDiffViewMemory,
  releaseCombinedDiffView,
  rememberCombinedDiffView
} from '../combined-diff/remember-view/combined-diff-view-cache'
import { readCombinedDiffViewSeed } from '../combined-diff/remember-view/combined-diff-view-seed'
import { buildCombinedDiffViewTabSuccession } from '../combined-diff/remember-view/combined-diff-view-tab-scope'
import { useCombinedDiffViewRestore } from '../combined-diff/remember-view/use-combined-diff-view-restore'
import { buildCombinedGitStatusSignature } from '../combined-diff/resolve-changes/combined-diff-git-status-signature'
import {
  EMPTY_GIT_BRANCH_ENTRIES,
  useCombinedDiffEntrySet
} from '../combined-diff/resolve-changes/use-combined-diff-entry-set'
import { useCombinedDiffSectionIndexMap } from '../combined-diff/resolve-changes/use-combined-diff-section-index-map'
import { useCombinedDiffSectionRowKeys } from '../combined-diff/resolve-changes/use-combined-diff-section-row-keys'
import { useCombinedDiffDirectScrollInput } from '../combined-diff/scroll-viewport/use-combined-diff-direct-scroll-input'
import { useCombinedDiffScrollAnchors } from '../combined-diff/scroll-viewport/use-combined-diff-scroll-anchors'
import { useCombinedDiffScrollPersistence } from '../combined-diff/scroll-viewport/use-combined-diff-scroll-persistence'
import { useCombinedDiffVirtualizer } from '../combined-diff/scroll-viewport/use-combined-diff-virtualizer'
import type { DiffSection } from '../diff/sections/diff-section-types'
import { buildTabViewContentKey } from './tab-view-state-content-key'
import {
  noteFramedEditorTabsAdded,
  receiveTabViewStateHandoff
} from './tab-view-state-handoff-store'

export type CombinedDiffV3Session = {
  readonly deliver: () => void
  readonly viewStateKey: string
  readonly stepFrame: (
    ms: number,
    options?: { readonly deferScroll?: boolean; readonly resize?: readonly [number, number] }
  ) => void
  readonly scrollAsUser: (scrollTop: number) => void
  readonly getScrollTop: () => number
  readonly getSec1Start: () => number
  readonly getSections: () => readonly DiffSection[]
  readonly unmount: () => void
}

function makeRect(top: number, height: number): DOMRect {
  return new DOMRect(0, top, 1200, height)
}

export function mountCombinedDiffV3Session(params: {
  readonly ws: WorkspaceIdentity
  readonly wsKey: string
  readonly combFile: OpenFile
  readonly combTab: Tab
  readonly seq: number
  readonly targetOffset: number
  readonly layoutFirst?: boolean
}): CombinedDiffV3Session {
  const { ws, wsKey, combFile, combTab, seq, targetOffset } = params
  const rafQueue = new Map<number, FrameRequestCallback>()
  let nextRafId = 1
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => rafQueue.delete(id))
  const roSet = new Set<{ cb: ResizeObserverCallback; targets: Set<Element> }>()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private readonly e: { cb: ResizeObserverCallback; targets: Set<Element> }
      constructor(cb: ResizeObserverCallback) {
        this.e = { cb, targets: new Set() }
        roSet.add(this.e)
      }
      observe(t: Element) {
        this.e.targets.add(t)
      }
      unobserve(t: Element) {
        this.e.targets.delete(t)
      }
      disconnect() {
        this.e.targets.clear()
        roSet.delete(this.e)
      }
    }
  )

  const gitEntries: GitStatusEntry[] = Array.from({ length: 10 }, (_, i) => ({
    path: `sec-${i}.ts`,
    status: 'modified',
    area: 'unstaged'
  }))
  const staleSections: DiffSection[] = gitEntries.map((e, i) => ({
    key: `unstaged:${e.path}`,
    path: e.path,
    status: e.status,
    area: 'unstaged',
    collapsed: i === 1,
    loading: false,
    dirty: false,
    diffResult: null,
    largeDiffRenderLimit: null,
    originalContent: 'a\n'.repeat(28),
    modifiedContent: 'b\n'.repeat(28),
    added: 10,
    removed: 10
  }))
  useAppStore.setState({
    openFiles: [combFile],
    unifiedTabsByWorktree: { [wsKey]: [combTab] },
    gitStatusByWorktree: { [wsKey]: gitEntries }
  })
  const viewStateKey = `${combFile.id}::${combTab.id}`
  clearCombinedDiffViewMemory()
  const seed = renderHook(() =>
    useCombinedDiffEntrySet({
      file: combFile,
      gitStatusEntries: gitEntries,
      liveBranchEntries: EMPTY_GIT_BRANCH_ENTRIES,
      sectionsRef: { current: staleSections },
      viewSeed: readCombinedDiffViewSeed(viewStateKey, wsKey),
      viewSeedConsumed: false
    })
  )
  const entrySignature = seed.result.current.entrySignature
  seed.unmount()
  const staleLease = claimCombinedDiffView(viewStateKey, wsKey)
  rememberCombinedDiffView(staleLease, {
    view: {
      entrySignature: params.layoutFirst ? entrySignature : 'stale',
      gitStatusSignature: buildCombinedGitStatusSignature(staleSections, gitEntries),
      sections: staleSections,
      sectionHeights: Object.fromEntries(
        gitEntries.map((_, i) => [i, 504]).filter(([i]) => i !== 1)
      ),
      loadedIndices: [0, 2, 3, 4, 5, 6, 7, 8, 9]
    },
    scrollAnchor: { key: 'unstaged:sec-6.ts', offset: 60, fallbackKeys: [], scrollTop: 2861 },
    scrollTop: 2861
  })
  releaseCombinedDiffView(staleLease)
  const deliver = () =>
    receiveTabViewStateHandoff({
      v: 1,
      transferId: `tx-comb-v3-${seq}`,
      seq,
      fromDoc: '2:0',
      toDoc: '1:0',
      workspaces: [ws],
      entries: [
        {
          handoffSeq: seq,
          ref: {
            display: ws,
            tabId: combTab.id,
            entityId: combFile.id,
            kind: 'combined-diff',
            contentKey: buildTabViewContentKey(combFile)!
          },
          mode: 'combined-diff',
          diffStyle: 'side-by-side',
          anchor: {
            kind: 'combined-diff',
            sectionKey: 'unstaged:sec-1.ts',
            fallbackKeys: ['unstaged:sec-2.ts'],
            sectionOffset: targetOffset,
            scrollTop: 566.6666870117188,
            collapsed: { defaultCollapsed: false, overrideKeys: [] }
          }
        }
      ]
    })

  if (params.layoutFirst) {
    noteFramedEditorTabsAdded({ unifiedTabsByWorktree: {} }, useAppStore.getState(), [wsKey])
  } else {
    deliver()
  }

  const rowHeights: Record<number, number> = { 0: 551, 1: 500 }
  let scrollTopValue = 0
  let pendingScroll = false
  let latestTotalSize = 5500
  let containerNode: HTMLDivElement | null = null
  let latestSections: DiffSection[] = []
  let latestSec1Start = -1
  let markUserInput: (() => void) | null = null
  const vpRect = makeRect(0, 862)
  const wireContainer = (node: HTMLDivElement | null): void => {
    if (!node || node === containerNode) {
      return
    }
    containerNode = node
    Object.defineProperties(node, {
      clientHeight: { get: () => 862, configurable: true },
      clientWidth: { get: () => 1200, configurable: true },
      scrollHeight: { get: () => Math.max(862, latestTotalSize), configurable: true },
      scrollTop: {
        get: () => scrollTopValue,
        set: (next: number) => {
          const max = Math.max(0, Math.max(862, latestTotalSize) - 862)
          const clamped = Math.max(0, Math.min(max, next))
          if (clamped !== scrollTopValue) {
            scrollTopValue = clamped
            pendingScroll = true
          }
        },
        configurable: true
      }
    })
    node.scrollTo = ((arg?: ScrollToOptions | number, y?: number) => {
      node.scrollTop = typeof arg === 'number' ? (y ?? 0) : (arg?.top ?? scrollTopValue)
    }) as HTMLDivElement['scrollTo']
    node.getBoundingClientRect = () => vpRect
    node.getClientRects = () => [vpRect] as unknown as DOMRectList
  }

  const Harness = (): React.JSX.Element => {
    const [sections, setSections] = useState<DiffSection[]>([])
    const [sectionHeights, setSectionHeights] = useState<Record<number, number>>({})
    const [generation, setGeneration] = useState(0)
    const [clampRestoreCount, setClampRestoreCount] = useState(0)
    const [programmaticScrollMarks] = useState(createProgrammaticScrollMarks)
    const scrollContainerRef = useRef<HTMLDivElement | null>(null)
    const registry = useCombinedDiffSectionLoadRegistry(sections)
    const succession = buildCombinedDiffViewTabSuccession(combFile.id, combTab.id)
    const [viewSeed] = useState(() =>
      readCombinedDiffViewSeed(viewStateKey, combFile.worktreeId, succession)
    )
    const [viewSeedConsumed, setViewSeedConsumed] = useState(false)
    const onViewSeedConsumed = useCallback(() => setViewSeedConsumed(true), [])
    const updateScrollbar = useCallback(() => {}, [])
    const entrySet = useCombinedDiffEntrySet({
      file: combFile,
      gitStatusEntries: gitEntries,
      liveBranchEntries: EMPTY_GIT_BRANCH_ENTRIES,
      sectionsRef: registry.sectionsRef,
      viewSeed,
      viewSeedConsumed
    })
    const restore = useCombinedDiffViewRestore({
      entrySet,
      file: combFile,
      gitStatusEntries: gitEntries,
      registry,
      setGeneration,
      setSectionHeights,
      setSections,
      succession,
      viewSeed,
      onViewSeedConsumed,
      viewStateKey
    })
    const { rowKeys, structureRevision } = useCombinedDiffSectionRowKeys({ generation, sections })
    const sectionIndexByKey = useCombinedDiffSectionIndexMap({
      entrySignature: entrySet.entrySignature,
      sections
    })
    const { hasDirectScrollInput, markDirectScrollInput } = useCombinedDiffDirectScrollInput(
      restore.handoffTarget
    )
    markUserInput = markDirectScrollInput
    const { latestDomScrollAnchorRef, memoryLeaseRef, scrollAnchorRef, scrollOffsetRef } = restore
    const virtualizer = useCombinedDiffVirtualizer({
      generation,
      programmaticScrollMarks,
      renderedIndicesRef: registry.renderedIndicesRef,
      rowKeys,
      scrollContainerRef,
      scrollOffsetRef,
      sectionHeights,
      sections,
      sideBySide: true
    })
    latestTotalSize = virtualizer.getTotalSize()
    latestSections = sections
    const anchors = useCombinedDiffScrollAnchors({
      clampRestoreCount,
      generation,
      hasDirectScrollInput,
      latestDomScrollAnchorRef,
      programmaticScrollMarks,
      scrollAnchorRef,
      scrollContainerRef,
      scrollOffsetRef,
      sectionIndexByKey,
      sections,
      sectionsRef: registry.sectionsRef,
      sideBySide: true,
      structureRevision,
      totalSize: latestTotalSize,
      memoryLeaseRef,
      virtualizer
    })
    useCombinedDiffScrollPersistence({
      anchors,
      entrySignature: entrySet.entrySignature,
      hasDirectScrollInput,
      programmaticScrollMarks,
      restore,
      scrollContainerRef,
      sectionCount: sections.length,
      sectionHeights,
      sections,
      setClampRestoreCount,
      updateScrollbar,
      viewStateKey
    })
    const setRef = useCallback((node: HTMLDivElement | null) => {
      scrollContainerRef.current = node
      wireContainer(node)
    }, [])
    const items = virtualizer.getVirtualItems()
    latestSec1Start = items.find((item) => item.index === 1)?.start ?? -1
    return (
      <div ref={setRef} data-combined-diff-viewport="">
        {items.map((item) => {
          const section = sections[item.index]!
          const h = section.collapsed ? 31 : (rowHeights[item.index] ?? 554)
          return (
            <div
              key={item.key}
              data-index={item.index}
              data-combined-diff-section-row=""
              data-combined-diff-section-key={section.key}
              ref={(el) => {
                if (el) {
                  Object.defineProperty(el, 'offsetHeight', { get: () => h, configurable: true })
                  el.getBoundingClientRect = () => makeRect(item.start - scrollTopValue, h)
                }
                virtualizer.measureElement(el)
              }}
            />
          )
        })}
      </div>
    )
  }

  const flushScroll = (): void => {
    if (pendingScroll && containerNode) {
      pendingScroll = false
      containerNode.dispatchEvent(new Event('scroll'))
    }
  }
  const view = render(<Harness />)
  return {
    deliver: () => act(deliver),
    viewStateKey,
    stepFrame: (ms, options) => {
      act(() => {
        if (!options?.deferScroll) {
          flushScroll()
        }
        if (options?.resize) {
          const [idx, h] = options.resize
          rowHeights[idx] = h
          const row = containerNode?.querySelector<HTMLElement>(
            `[data-combined-diff-section-row][data-index="${idx}"]`
          )
          if (row) {
            const entry = {
              target: row,
              borderBoxSize: [{ blockSize: h, inlineSize: 1200 }]
            } as unknown as ResizeObserverEntry
            for (const ro of roSet) {
              if (ro.targets.has(row)) {
                ro.cb([entry], {} as ResizeObserver)
              }
            }
          }
        }
        vi.advanceTimersByTime(ms)
        if (!options?.deferScroll) {
          flushScroll()
        }
        const batch = Array.from(rafQueue)
        rafQueue.clear()
        for (const [, cb] of batch) {
          cb(performance.now())
        }
        if (!options?.deferScroll) {
          flushScroll()
        }
      })
    },
    scrollAsUser: (nextScrollTop) => {
      act(() => {
        markUserInput?.()
        containerNode!.scrollTop = nextScrollTop
        flushScroll()
      })
    },
    getScrollTop: () => scrollTopValue,
    getSec1Start: () => latestSec1Start,
    getSections: () => latestSections,
    unmount: () => view.unmount()
  }
}
