import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type React from 'react'
import type { ProgrammaticScrollMarks } from '@/lib/list-interaction/virtualized-scrolling/programmatic-scroll-marks'
import type { DiffSection } from '../../diff/sections/diff-section-types'
import {
  readCombinedDiffViewMemory,
  rememberCombinedDiffView
} from '../remember-view/combined-diff-view-cache'
import type { CombinedDiffViewRestore } from '../remember-view/use-combined-diff-view-restore'
import {
  useCombinedDiffViewStateHandoff,
  type PendingCombinedDiffHandoffRestore
} from '../../view-state-handoff/combined-diff-view-handoff'
import type { CombinedDiffScrollAnchors } from './use-combined-diff-scroll-anchors'

const MAX_HANDOFF_RESTORE_RETRIES = 6

export function useCombinedDiffScrollPersistence({
  anchors,
  entrySignature,
  hasDirectScrollInput,
  programmaticScrollMarks,
  restore,
  scrollContainerRef,
  sectionCount,
  sectionHeights,
  sections,
  setClampRestoreCount,
  updateScrollbar,
  viewStateKey
}: {
  anchors: CombinedDiffScrollAnchors
  entrySignature: string
  hasDirectScrollInput: () => boolean
  programmaticScrollMarks: ProgrammaticScrollMarks
  restore: CombinedDiffViewRestore
  scrollContainerRef: React.RefObject<HTMLDivElement | null>
  sectionCount: number
  sectionHeights: Record<number, number>
  sections: DiffSection[]
  setClampRestoreCount: React.Dispatch<React.SetStateAction<number>>
  updateScrollbar: () => void
  viewStateKey: string
}): void {
  const {
    handoffTarget,
    latestDomScrollAnchorRef,
    memoryLeaseRef,
    scrollAnchorRef,
    scrollOffsetRef
  } = restore
  const { persistScrollAnchor, recordVirtualScrollAnchor, writeScrollAnchor } = anchors
  const handoffRestoreTargetRef = useRef<PendingCombinedDiffHandoffRestore | null>(null)
  const [handoffCheckEpoch, setHandoffCheckEpoch] = useState(0)
  const onHandoffRestoreArmed = useCallback((): void => {
    setHandoffCheckEpoch((epoch) => epoch + 1)
  }, [])
  useCombinedDiffViewStateHandoff({
    ...handoffTarget,
    sections,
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
  })

  useLayoutEffect(() => {
    const container = scrollContainerRef.current
    if (!container) {
      return
    }

    const memory = readCombinedDiffViewMemory(viewStateKey)
    if (memory?.view && memory.view.entrySignature === entrySignature) {
      scrollOffsetRef.current = memory.scrollTop ?? 0
    }

    let anchorIdleTimerId: number | null = null
    let anchorFrameId: number | null = null
    const cancelScheduledAnchorPersist = (): void => {
      if (anchorIdleTimerId !== null) {
        window.clearTimeout(anchorIdleTimerId)
        anchorIdleTimerId = null
      }
      if (anchorFrameId !== null) {
        window.cancelAnimationFrame(anchorFrameId)
        anchorFrameId = null
      }
    }
    const scheduleSettledAnchorPersist = (): void => {
      cancelScheduledAnchorPersist()
      anchorIdleTimerId = window.setTimeout(() => {
        anchorIdleTimerId = null
        if (hasDirectScrollInput()) {
          // Idle timers can fire mid-wheel while TanStack’s virtual window is still transitional.
          scheduleSettledAnchorPersist()
          return
        }
        anchorFrameId = window.requestAnimationFrame(() => {
          anchorFrameId = null
          persistScrollAnchor()
        })
      }, 150)
    }

    const updateCachedScrollPosition = ({
      recordDomAnchor,
      scheduleSettled,
      scrollTop,
      writeAnchor
    }: {
      recordDomAnchor: boolean
      scheduleSettled: boolean
      scrollTop: number
      writeAnchor: boolean
    }): void => {
      scrollOffsetRef.current = scrollTop
      if (writeAnchor) {
        if (recordDomAnchor) {
          persistScrollAnchor()
        } else {
          writeScrollAnchor()
        }
      }
      if (scheduleSettled) {
        scheduleSettledAnchorPersist()
      }
      updateScrollbar()
      rememberCombinedDiffView(memoryLeaseRef.current, { scrollTop })
    }
    let lastScrollHeight = container.scrollHeight
    const handleScroll = (event: Event): void => {
      const scrollTop = container.scrollTop
      const scrollHeight = container.scrollHeight
      const maxScrollTop = Math.max(0, scrollHeight - container.clientHeight)
      const shrank = scrollHeight < lastScrollHeight - 1
      lastScrollHeight = scrollHeight
      if (programmaticScrollMarks.consume(event, scrollTop, maxScrollTop)) {
        // A measured row above the reader can shift pixels without changing their section offset.
        if (!handoffRestoreTargetRef.current) {
          rememberCombinedDiffView(memoryLeaseRef.current, { scrollTop })
        }
        updateScrollbar()
        return
      }
      if (shrank && scrollTop >= maxScrollTop - 1 && scrollOffsetRef.current > maxScrollTop + 1) {
        // A newly unreachable offset clamped to max is browser layout, not user intent; restore the anchor instead of recording it.
        setClampRestoreCount((count) => count + 1)
        updateScrollbar()
        return
      }
      // Unmarked scrolls are user intent even if main-thread jank delays their events.
      handoffRestoreTargetRef.current = null
      recordVirtualScrollAnchor(scrollTop)
      updateCachedScrollPosition({
        recordDomAnchor: false,
        scheduleSettled: true,
        scrollTop,
        writeAnchor: true
      })
    }

    // Detach during layout so outgoing tabs snapshot before teardown emits a reset-to-top scroll.
    updateScrollbar()
    const resizeObserver = new ResizeObserver(updateScrollbar)
    resizeObserver.observe(container)
    container.addEventListener('scroll', handleScroll)
    return () => {
      cancelScheduledAnchorPersist()
      if (latestDomScrollAnchorRef.current) {
        scrollAnchorRef.current = latestDomScrollAnchorRef.current
      }
      updateCachedScrollPosition({
        recordDomAnchor: false,
        scheduleSettled: false,
        scrollTop: scrollOffsetRef.current,
        writeAnchor: true
      })
      resizeObserver.disconnect()
      container.removeEventListener('scroll', handleScroll)
    }
  }, [
    entrySignature,
    hasDirectScrollInput,
    latestDomScrollAnchorRef,
    memoryLeaseRef,
    persistScrollAnchor,
    programmaticScrollMarks,
    recordVirtualScrollAnchor,
    scrollAnchorRef,
    scrollContainerRef,
    scrollOffsetRef,
    sectionCount,
    setClampRestoreCount,
    updateScrollbar,
    writeScrollAnchor,
    viewStateKey
  ])

  useLayoutEffect(() => {
    updateScrollbar()
    const container = scrollContainerRef.current
    const hasPendingHandoff = handoffCheckEpoch > 0 && handoffRestoreTargetRef.current !== null
    if (!container || (container.scrollTop <= 0 && !hasPendingHandoff)) {
      return
    }

    let frameId: number | null = null
    const timerId = window.setTimeout(() => {
      if (!container.isConnected) {
        return
      }
      if (hasDirectScrollInput()) {
        handoffRestoreTargetRef.current = null
        return
      }
      frameId = window.requestAnimationFrame(() => {
        frameId = null
        const pendingHandoff = handoffRestoreTargetRef.current
        if (pendingHandoff) {
          if (hasDirectScrollInput()) {
            handoffRestoreTargetRef.current = null
            return
          }
          if (
            scrollAnchorRef.current?.key !== pendingHandoff.anchor.key ||
            Math.abs(scrollAnchorRef.current.offset - pendingHandoff.anchor.offset) > 1
          ) {
            handoffRestoreTargetRef.current = null
            persistScrollAnchor()
            return
          }
          const targetRow = Array.from(
            container.querySelectorAll<HTMLElement>('[data-combined-diff-section-row]')
          ).find((row) => row.dataset.combinedDiffSectionKey === pendingHandoff.anchor.key)
          const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight)
          const domOffset = targetRow
            ? container.getBoundingClientRect().top - targetRow.getBoundingClientRect().top
            : null
          const clampedAtBottom =
            domOffset !== null &&
            domOffset < pendingHandoff.anchor.offset - 2 &&
            container.scrollTop >= maxScrollTop - 2
          const landed =
            domOffset !== null &&
            (Math.abs(domOffset - pendingHandoff.anchor.offset) <= 2 || clampedAtBottom)
          if (!landed && pendingHandoff.retries < MAX_HANDOFF_RESTORE_RETRIES) {
            pendingHandoff.retries += 1
            const retryAnchor = { ...pendingHandoff.anchor, scrollTop: container.scrollTop }
            scrollAnchorRef.current = retryAnchor
            latestDomScrollAnchorRef.current = retryAnchor
            setClampRestoreCount((count) => count + 1)
            setHandoffCheckEpoch((epoch) => epoch + 1)
            return
          }
          handoffRestoreTargetRef.current = null
        }
        persistScrollAnchor()
      })
    }, 300)

    return () => {
      window.clearTimeout(timerId)
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId)
      }
    }
  }, [
    handoffCheckEpoch,
    hasDirectScrollInput,
    latestDomScrollAnchorRef,
    persistScrollAnchor,
    scrollAnchorRef,
    scrollContainerRef,
    sectionHeights,
    sections,
    setClampRestoreCount,
    updateScrollbar
  ])
}
