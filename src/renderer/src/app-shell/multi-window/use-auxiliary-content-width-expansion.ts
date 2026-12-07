import { useEffect, useRef } from 'react'

export const AUXILIARY_NARROW_SIDEBAR_MAX_WIDTH = 840
export const AUXILIARY_EDITOR_EXPANDED_TARGET_WIDTH = 1240

export type AuxiliaryContentWidthExpansionDecisionInput = {
  previousOpenTabCount: number
  currentOpenTabCount: number
  viewportWidth: number
  hasExpandedOnce: boolean
  narrowMaxWidth?: number
}

export type UseAuxiliaryContentWidthExpansionOptions = {
  enabled?: boolean
  narrowMaxWidth?: number
  expandedTargetWidth?: number
  requestWidth?: (targetWidth: number) => Promise<void> | void
}

function normalizeOpenTabCount(count: number): number {
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
}

export function shouldRequestAuxiliaryContentWidthExpansion({
  previousOpenTabCount,
  currentOpenTabCount,
  viewportWidth,
  hasExpandedOnce,
  narrowMaxWidth = AUXILIARY_NARROW_SIDEBAR_MAX_WIDTH
}: AuxiliaryContentWidthExpansionDecisionInput): boolean {
  if (hasExpandedOnce) {
    return false
  }
  if (previousOpenTabCount > 0 || currentOpenTabCount <= 0) {
    return false
  }
  return Number.isFinite(viewportWidth) && viewportWidth > 0 && viewportWidth < narrowMaxWidth
}

/** Expands a narrow auxiliary window once on the first 0 -> >=1 editor/diff tab transition. */
export function useAuxiliaryContentWidthExpansion(
  openEditorTabCount: number,
  options: UseAuxiliaryContentWidthExpansionOptions = {}
): void {
  const {
    enabled = true,
    narrowMaxWidth = AUXILIARY_NARROW_SIDEBAR_MAX_WIDTH,
    expandedTargetWidth = AUXILIARY_EDITOR_EXPANDED_TARGET_WIDTH,
    requestWidth
  } = options
  const normalizedCount = normalizeOpenTabCount(openEditorTabCount)
  const wasEnabledRef = useRef(false)
  const previousCountRef = useRef(0)
  const hasExpandedOnceRef = useRef(false)

  useEffect(() => {
    if (!enabled) {
      wasEnabledRef.current = false
      previousCountRef.current = normalizedCount
      return
    }

    // Seed baseline on initial mount or hydration completion so persisted tabs never trigger resize.
    if (!wasEnabledRef.current) {
      wasEnabledRef.current = true
      previousCountRef.current = normalizedCount
      if (normalizedCount > 0) {
        hasExpandedOnceRef.current = true
      }
      return
    }

    const previousOpenTabCount = previousCountRef.current
    previousCountRef.current = normalizedCount

    const viewportWidth = typeof window === 'undefined' ? 0 : window.innerWidth
    if (normalizedCount > 0 && Number.isFinite(viewportWidth) && viewportWidth >= narrowMaxWidth) {
      // Respect subsequent manual narrowing once an editor tab has been viewed in a wide window.
      hasExpandedOnceRef.current = true
      return
    }

    if (
      !shouldRequestAuxiliaryContentWidthExpansion({
        previousOpenTabCount,
        currentOpenTabCount: normalizedCount,
        viewportWidth,
        hasExpandedOnce: hasExpandedOnceRef.current,
        narrowMaxWidth
      })
    ) {
      return
    }

    const invoke =
      requestWidth ??
      (typeof window !== 'undefined'
        ? window.api?.windows?.requestAuxiliaryContentWidth
        : undefined)
    if (typeof invoke !== 'function') {
      return
    }

    hasExpandedOnceRef.current = true
    void Promise.resolve(invoke(expandedTargetWidth)).catch(() => undefined)
  }, [enabled, expandedTargetWidth, narrowMaxWidth, normalizedCount, requestWidth])
}
