import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useSyncExternalStore,
  type MutableRefObject,
  type RefObject
} from 'react'
import type { Editor } from '@tiptap/react'
import type { VirtualMarkdownPreviewNavigation } from '../markdown-preview/viewport/use-markdown-preview-navigation'
import { registerLiveEditorView } from './live-editor-view-registry'
import {
  applyLargeMarkdownPreviewHandoff,
  attachMarkdownWaitInputCancel,
  captureMarkdownAnchorFromDom,
  matchMarkdownSurfaceSlot,
  resolveMarkdownHandoffScrollTop,
  runBoundedMarkdownScrollRestore
} from './markdown-anchor-dom'
import { resolveViewHandoffIdentity } from './monaco-view-state-handoff'
import { computeMarkdownContentVersion } from './tab-view-state-content-key'
import {
  consumeTabViewStateHandoff,
  discardTabViewStateHandoff,
  hasPendingOrAppliedViewStateHandoff,
  peekTabViewStateHandoff,
  subscribeTabViewStateHandoff
} from './tab-view-state-handoff-store'

const noopUnsub = (): void => {}
const falseSnapshot = (): boolean => false

function useMarkdownHandoffSuppressCache(
  fileId: string | null | undefined,
  tabId: string | null | undefined
): boolean {
  const identity = resolveViewHandoffIdentity(fileId ?? undefined, tabId ?? undefined)
  const display = identity?.display ?? null
  const resolvedTabId = identity?.tabId ?? null
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      display && resolvedTabId
        ? subscribeTabViewStateHandoff(display, resolvedTabId, onStoreChange)
        : noopUnsub,
    [display, resolvedTabId]
  )
  const getSnapshot = useCallback(
    () =>
      display && resolvedTabId
        ? hasPendingOrAppliedViewStateHandoff(display, resolvedTabId)
        : false,
    [display, resolvedTabId]
  )
  return useSyncExternalStore(subscribe, getSnapshot, falseSnapshot)
}

function useRegisterLiveMarkdownCapture(
  fileId: string | null,
  tabId: string | null,
  kind: 'markdown-preview' | 'markdown-rich',
  content: string,
  containerRef: RefObject<HTMLDivElement | null>,
  bodyRef: RefObject<HTMLDivElement | null>
): void {
  useLayoutEffect(() => {
    if (!fileId || !tabId) {
      return
    }
    return registerLiveEditorView(fileId, tabId, () => {
      const markdown = captureMarkdownAnchorFromDom(containerRef.current, bodyRef.current)
      return markdown
        ? {
            kind,
            mode: kind,
            anchor: markdown,
            contentVersion: computeMarkdownContentVersion(content)
          }
        : null
    })
  }, [bodyRef, containerRef, content, fileId, kind, tabId])
}

function useMarkdownSurfaceViewStateHandoff(params: {
  readonly kind: 'markdown-preview' | 'markdown-rich'
  readonly fileId: string | null
  readonly tabId: string | null
  readonly scrollCacheKey: string
  readonly content: string
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly bodyRef: RefObject<HTMLDivElement | null>
  readonly hasExplicitAnchor: boolean
  readonly ready: boolean
  readonly largePreview: boolean
  readonly largeNavigationRef?: MutableRefObject<VirtualMarkdownPreviewNavigation | null>
}): boolean {
  const {
    kind,
    fileId,
    tabId,
    scrollCacheKey,
    content,
    containerRef,
    bodyRef,
    hasExplicitAnchor,
    ready,
    largePreview,
    largeNavigationRef
  } = params
  useRegisterLiveMarkdownCapture(fileId, tabId, kind, content, containerRef, bodyRef)

  useEffect(() => {
    const identity = resolveViewHandoffIdentity(fileId ?? undefined, tabId ?? undefined)
    if (!identity) {
      return
    }
    if (hasExplicitAnchor) {
      discardTabViewStateHandoff(identity.display, identity.tabId)
      return
    }
    if (!ready && !largePreview) {
      return
    }
    let cancelRestore: (() => void) | null = null
    let applied = false
    let userInteracted = false
    const detachWaitInput = attachMarkdownWaitInputCancel(containerRef.current, () => {
      userInteracted = true
      detachWaitInput()
      cancelRestore?.()
      cancelRestore = null
      if (!applied) {
        discardTabViewStateHandoff(identity.display, identity.tabId)
      }
    })
    const tryApply = (): void => {
      if (applied || userInteracted) {
        return
      }
      const matched = matchMarkdownSurfaceSlot(
        peekTabViewStateHandoff(identity.display, identity.tabId, identity.contentKey),
        kind
      )
      if (matched.kind === 'skip') {
        return
      }
      const { slot } = matched
      if (matched.kind === 'mode-only') {
        applied = true
        detachWaitInput()
        consumeTabViewStateHandoff(identity.display, identity.tabId, slot.transferId, slot.seq)
        return
      }
      const container = containerRef.current
      if (!container) {
        return
      }
      if (largePreview) {
        if (!ready || !largeNavigationRef?.current) {
          // Wait for worker document & virtual navigation surface; never fall back to 0-height scroll.
          return
        }
        applied = true
        detachWaitInput()
        applyLargeMarkdownPreviewHandoff({
          navigation: largeNavigationRef.current,
          anchor: matched.anchor,
          handoffContentVersion: slot.entry.contentVersion,
          currentContent: content
        })
        consumeTabViewStateHandoff(identity.display, identity.tabId, slot.transferId, slot.seq)
        return
      }
      applied = true
      detachWaitInput()
      cancelRestore = runBoundedMarkdownScrollRestore(
        container,
        scrollCacheKey,
        () =>
          resolveMarkdownHandoffScrollTop({
            anchor: matched.anchor,
            handoffContentVersion: slot.entry.contentVersion,
            currentContent: content,
            container,
            bodyEl: bodyRef.current
          }),
        () =>
          consumeTabViewStateHandoff(identity.display, identity.tabId, slot.transferId, slot.seq),
        () => discardTabViewStateHandoff(identity.display, identity.tabId)
      )
    }
    tryApply()
    const unsub = subscribeTabViewStateHandoff(identity.display, identity.tabId, tryApply)
    return () => {
      unsub()
      detachWaitInput()
      cancelRestore?.()
    }
  }, [
    bodyRef,
    containerRef,
    content,
    fileId,
    hasExplicitAnchor,
    kind,
    largeNavigationRef,
    largePreview,
    ready,
    scrollCacheKey,
    tabId
  ])

  return useMarkdownHandoffSuppressCache(fileId, tabId)
}

export function useMarkdownPreviewViewStateHandoff(params: {
  readonly fileId: string | null
  readonly viewStateId: string | null
  readonly scrollCacheKey: string
  readonly content: string
  readonly rootRef: RefObject<HTMLDivElement | null>
  readonly bodyRef: RefObject<HTMLDivElement | null>
  readonly largePreview: boolean
  readonly largeReady?: boolean
  readonly largeNavigationRef: MutableRefObject<VirtualMarkdownPreviewNavigation | null>
  readonly initialAnchor: string | null
}): boolean {
  return useMarkdownSurfaceViewStateHandoff({
    kind: 'markdown-preview',
    fileId: params.fileId,
    tabId: params.viewStateId ?? params.fileId,
    scrollCacheKey: params.scrollCacheKey,
    content: params.content,
    containerRef: params.rootRef,
    bodyRef: params.bodyRef,
    hasExplicitAnchor: Boolean(params.initialAnchor),
    ready: params.largeReady ?? true,
    largePreview: params.largePreview,
    largeNavigationRef: params.largeNavigationRef
  })
}

export function useRichMarkdownViewStateHandoff(params: {
  readonly fileId: string
  readonly viewStateId: string | undefined
  readonly scrollCacheKey: string
  readonly content: string
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>
  readonly rootRef: RefObject<HTMLDivElement | null>
  readonly editor: Editor | null
  readonly hasPendingAnchor: boolean
}): boolean {
  return useMarkdownSurfaceViewStateHandoff({
    kind: 'markdown-rich',
    fileId: params.fileId,
    tabId: params.viewStateId ?? params.fileId,
    scrollCacheKey: params.scrollCacheKey,
    content: params.content,
    containerRef: params.scrollContainerRef,
    bodyRef: params.rootRef,
    hasExplicitAnchor: params.hasPendingAnchor,
    ready: Boolean(params.editor),
    largePreview: false
  })
}
