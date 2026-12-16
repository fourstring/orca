import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { Components } from 'react-markdown'
import { createProgrammaticScrollMarks } from '@/lib/list-interaction/virtualized-scrolling/programmatic-scroll-marks'
import { useTranslate } from '@/i18n/use-translate'
import { useUiLanguageRevision } from '@/i18n/use-ui-language-revision'
import { scrollTopCache } from '@/components/editor/model-lifetime/retention/editor-view-state-cache'
import { renderMarkdownPreviewTree } from '../render-tree/markdown-preview-render-tree'
import {
  getMarkdownPreviewAnchorScrollTop,
  scrollMarkdownPreviewVirtualizer
} from './markdown-preview-anchor-navigation'
import { VIRTUALIZED_SCROLL_ANCHOR_RECORD_EVENT } from '@/lib/list-interaction/virtualized-scrolling/useVirtualizedScrollAnchor'
import type { MarkdownPreviewSearchInstance } from '../search/markdown-preview-search'
import { useMarkdownPreviewSearchReveal } from '../search/use-markdown-preview-search-reveal'
import type {
  MarkdownPreviewDocumentMatch,
  MarkdownPreviewRenderedBlock
} from '../document-worker/markdown-preview-document-types'
import type { PreviewSourceDocument } from '../document-worker/markdown-preview-document-tree'
import {
  MARKDOWN_PREVIEW_OVERSCAN,
  markdownPreviewMinimumRowHeight,
  markdownPreviewViewportIndices,
  markdownPreviewRequestIndices
} from './markdown-preview-viewport-budget'
import {
  refreshMarkdownPreviewRowMeasurements,
  pruneMarkdownPreviewRowMeasurements,
  shouldAdjustMarkdownPreviewRowScroll
} from './markdown-preview-row-measurements'
import { useMarkdownPreviewBodyLayout } from './use-markdown-preview-body-layout'
import {
  markdownPreviewScrollAnchorKey,
  useMarkdownPreviewScrollAnchor
} from './use-markdown-preview-scroll-anchor'
import {
  useMarkdownPreviewNavigation,
  type PreviewReveal,
  type VirtualMarkdownPreviewNavigation
} from './use-markdown-preview-navigation'

import type { MarkdownPreviewDocumentClient } from '../document-worker/markdown-preview-document-client'
import { revealMarkdownNavigationDetails } from '../../markdown/navigation/markdown-navigation-details'
import type { ResolvedInlineAnchor } from '../../../../../../shared/inline-chat/inline-chat-types'
import { getInlineChatRevealRange } from '@/components/inline-chat/inline-chat-reveal-contract'

export type PreviewAnchorTarget = { element: HTMLElement; inline: Range | null }
type PreviewOwner = { line: number; index?: number }
export type PreviewChatNavigation = VirtualMarkdownPreviewNavigation & {
  document?: PreviewSourceDocument
  renderedOffset?: number
  inlineChatLine?: (line: number, index?: number) => boolean
}

export function createMarkdownPreviewBlockReveal() {
  let pending:
    | {
        id: string
        coordinates: string
        root: HTMLElement
        navigating: boolean
        acquire: () => void
        finish: (found: boolean) => void
      }
    | undefined
  let frame: number | undefined
  const cancel = () => pending?.finish(false)
  const cancelFrame = () => {
    if (frame !== undefined) {
      cancelAnimationFrame(frame)
      frame = undefined
    }
  }
  const schedule = (target?: PreviewAnchorTarget) => {
    cancelFrame()
    const request = pending
    if (!request || !target || !request.root.contains(target.element)) {
      return request?.acquire()
    }
    const { element, inline } = target
    revealMarkdownNavigationDetails(element)
    frame = requestAnimationFrame(() => {
      frame = undefined
      const { root } = request
      if (pending !== request || !root.contains(element)) {
        return request.acquire()
      }
      if (element.closest('[data-preview-block-settled="false"]')) {
        return
      }
      if (inline) {
        root.scrollTop = getMarkdownPreviewAnchorScrollTop(root, inline, 'center')
      } else {
        element.scrollIntoView({ block: 'center', inline: 'nearest' })
      }
      root.dispatchEvent(new Event(VIRTUALIZED_SCROLL_ANCHOR_RECORD_EVENT))
      if (pending === request) {
        request.finish(true)
      }
    })
  }
  return {
    cancel,
    reconcile(root: HTMLElement | null, anchors: readonly ResolvedInlineAnchor[]) {
      if (pending) {
        const current = anchors.find((anchor) => anchor.anchorId === pending?.id)
        if (
          root !== pending.root ||
          current?.resolution.kind !== 'anchored' ||
          JSON.stringify(getInlineChatRevealRange(current)) !== pending.coordinates
        ) {
          cancel()
        }
      }
    },
    mounted(targets: Map<string, PreviewAnchorTarget>) {
      if (pending) {
        schedule(targets.get(pending.id))
      }
    },
    reveal(
      root: HTMLElement,
      anchor: ResolvedInlineAnchor,
      target: PreviewAnchorTarget | undefined,
      owner: PreviewOwner,
      navigation: PreviewChatNavigation | null
    ) {
      const mounted = target && root.contains(target.element)
      const stale = Math.abs((navigation?.renderedOffset ?? root.scrollTop) - root.scrollTop) > 1
      const navigating = !mounted || !!pending?.navigating || stale
      cancel()
      return new Promise<boolean>((resolve) => {
        const timer = window.setTimeout(cancel, 5000)
        pending = {
          id: anchor.anchorId,
          coordinates: JSON.stringify(getInlineChatRevealRange(anchor)),
          root,
          navigating: false,
          acquire() {
            if (pending !== this || this.navigating) {
              return
            }
            this.navigating = true
            const navigate = navigation?.inlineChatLine ?? navigation?.sourceLine
            if (!navigate?.(owner.line, owner.index)) {
              cancel()
            }
          },
          finish(found) {
            cancelFrame()
            window.clearTimeout(timer)
            pending = undefined
            resolve(found)
          }
        }
        if (navigating) {
          pending.acquire()
        }
        schedule(target)
      })
    }
  }
}

export function previewSourceOwner(document: PreviewSourceDocument, start: number, end: number) {
  let first: PreviewOwner | null = null
  for (const block of document.blocks) {
    const { sourceLine, sourceColumn, sourceEndLine, index } = block
    if (sourceLine === null || sourceLine > end || (sourceEndLine ?? sourceLine) < start) {
      continue
    }
    const spans =
      sourceColumn === undefined
        ? (block.sourceSpans ?? [])
        : [[sourceLine, sourceEndLine ?? sourceLine]]
    for (const [from, to] of spans) {
      const line = Math.max(start, from)
      if (
        line <= Math.min(end, to) &&
        (!first || line < first.line || (line === first.line && sourceColumn !== undefined))
      ) {
        first = { line, index }
        if (line === start && sourceColumn !== undefined) {
          return first
        }
      }
    }
  }
  return first
}

export function previewSourceRow(document: PreviewSourceDocument, line: number) {
  return previewSourceOwner(document, line, line)?.index ?? -1
}

const RenderedBlock = memo(function RenderedBlock({
  block,
  components
}: {
  block: MarkdownPreviewRenderedBlock
  components: Components
}) {
  useUiLanguageRevision()
  return <>{renderMarkdownPreviewTree(block.tree, components)}</>
})

export function VirtualMarkdownPreviewBody({
  inert,
  revision,
  document,
  client,
  components,
  rootRef,
  bodyRef,
  navigationRef,
  query,
  matches,
  activeMatchIndex,
  searchInstance,
  scrollCacheKey,
  activeAnnotationBlockKey
}: {
  inert: boolean
  revision: number
  document: PreviewSourceDocument
  client: MarkdownPreviewDocumentClient
  components: Components
  rootRef: RefObject<HTMLDivElement | null>
  bodyRef: RefObject<HTMLDivElement | null>
  navigationRef: RefObject<VirtualMarkdownPreviewNavigation | null>
  query: string
  matches: MarkdownPreviewDocumentMatch[]
  activeMatchIndex: number
  searchInstance: MarkdownPreviewSearchInstance
  scrollCacheKey: string
  activeAnnotationBlockKey: string | null
}) {
  const t = useTranslate()
  const [rendered, setRendered] = useState<{
    client: MarkdownPreviewDocumentClient
    blocks: MarkdownPreviewRenderedBlock[]
    indicesKey: string
  } | null>(null)
  const [scrollMarks] = useState(createProgrammaticScrollMarks)
  const [anchor, setAnchor] = useState<PreviewReveal | null>(null)
  const virtualBodyRef = useRef<HTMLDivElement>(null)
  const activeMatch = matches[activeMatchIndex]
  const annotationLine = Number(activeAnnotationBlockKey?.split(':')[1]?.split('-')[0])
  const pinnedAnnotationIndex = Number.isInteger(annotationLine)
    ? document.blocks.findIndex(
        (block) =>
          block.sourceLine !== null &&
          block.sourceLine <= annotationLine &&
          (block.sourceEndLine ?? block.sourceLine) >= annotationLine
      )
    : -1
  const getItemKey = useCallback(
    (index: number) => markdownPreviewScrollAnchorKey(document.blocks[index]),
    [document]
  )
  const layout = useMarkdownPreviewBodyLayout(virtualBodyRef, rootRef)
  const minimumRowHeight = markdownPreviewMinimumRowHeight(layout.height)
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: document.blocks.length,
    getScrollElement: () => rootRef.current,
    estimateSize: (index) => Math.max(minimumRowHeight, document.blocks[index].estimate),
    getItemKey,
    initialOffset: () => scrollTopCache.get(scrollCacheKey) ?? 0,
    scrollToFn: (offset, options, instance) =>
      scrollMarkdownPreviewVirtualizer(offset, options, instance, scrollMarks),
    scrollMargin: layout.margin,
    overscan: MARKDOWN_PREVIEW_OVERSCAN,
    rangeExtractor: (range) => markdownPreviewViewportIndices(range, pinnedAnnotationIndex)
  })
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = shouldAdjustMarkdownPreviewRowScroll
  useLayoutEffect(() => {
    pruneMarkdownPreviewRowMeasurements(virtualizer)
  }, [document, virtualizer])
  const measuredMinimumHeight = useRef(minimumRowHeight)
  useLayoutEffect(() => {
    refreshMarkdownPreviewRowMeasurements(
      virtualizer,
      virtualBodyRef.current,
      measuredMinimumHeight.current !== minimumRowHeight
    )
    measuredMinimumHeight.current = minimumRowHeight
  }, [minimumRowHeight, rendered, virtualizer])
  const rows = virtualizer.getVirtualItems()
  const indicesKey = markdownPreviewRequestIndices(
    rows.map((row) => row.index),
    [activeMatch?.block ?? -1, anchor?.index ?? -1, pinnedAnnotationIndex]
  ).join(',')
  useEffect(() => {
    let current = true
    const indices = indicesKey ? indicesKey.split(',').map(Number) : []
    void client
      .request({ type: 'blocks', indices })
      .then((response) => {
        if (current && response.type === 'blocks') {
          setRendered({ client, blocks: response.blocks, indicesKey })
        }
      })
      .catch(() => {})
    return () => {
      current = false
      client.cancel('blocks')
    }
  }, [client, indicesKey])
  const viewportReady = rendered?.client === client && rendered.indicesKey === indicesKey
  const viewport = { rootRef, virtualizer, scrollMarks, viewportReady }
  const renderedBlocks = rendered?.client === client ? rendered.blocks : null
  useMarkdownPreviewScrollAnchor({ ...viewport, blocks: document.blocks, scrollCacheKey, revision })
  const revealSearchMatch = useMarkdownPreviewSearchReveal({
    ...viewport,
    client,
    query,
    activeMatch,
    blocks: renderedBlocks,
    components,
    bodyRef,
    searchInstance
  })
  const standardNavigation = useRef<VirtualMarkdownPreviewNavigation | null>(null)
  useMarkdownPreviewNavigation({
    ...viewport,
    document,
    bodyRef,
    navigationRef: standardNavigation,
    revealSearchMatch,
    renderedBlocks,
    anchor,
    setAnchor
  })
  useImperativeHandle(navigationRef, (): PreviewChatNavigation => ({
    ...standardNavigation.current!,
    document,
    renderedOffset: virtualizer.scrollOffset ?? 0,
    inlineChatLine(line, index = previewSourceRow(document, line)) {
      if (index === -1) {
        return false
      }
      setAnchor(null)
      rootRef.current?.dispatchEvent(new Event(VIRTUALIZED_SCROLL_ANCHOR_RECORD_EVENT))
      virtualizer.scrollToIndex(index, { align: 'center' })
      return true
    }
  }))

  const available = new Map(renderedBlocks?.map((block) => [block.index, block] as const))
  return (
    <div
      ref={virtualBodyRef}
      inert={inert || undefined}
      className="relative w-full"
      style={{ height: virtualizer.getTotalSize() }}
      data-markdown-virtual-preview="true"
    >
      {rows.map((row) => {
        const block = available.get(row.index)
        const blockMeta = document.blocks[row.index]
        return (
          <div
            key={row.key}
            data-index={row.index}
            data-preview-block-index={row.index}
            data-preview-block-key={markdownPreviewScrollAnchorKey(blockMeta)}
            data-preview-block-source-line={blockMeta?.sourceLine ?? undefined}
            data-preview-block-source-end-line={blockMeta?.sourceEndLine ?? undefined}
            data-preview-block-source-exact={blockMeta?.sourceColumn !== undefined}
            data-preview-block-settled={viewportReady && !virtualizer.isScrolling}
            data-preview-block-loaded={block ? true : undefined}
            ref={block ? virtualizer.measureElement : undefined}
            className="absolute left-0 top-0 w-full flow-root"
            style={{
              transform: `translateY(${row.start - virtualizer.options.scrollMargin}px)`,
              minHeight: block ? minimumRowHeight : Math.max(minimumRowHeight, row.size)
            }}
          >
            {block?.oversized ? (
              <p className="text-sm text-muted-foreground" data-markdown-preview-non-source="true">
                {t(
                  'editor.markdownPreview.blockTooLarge',
                  'This block is too large to render. Open source view to read it.'
                )}
              </p>
            ) : block ? (
              <RenderedBlock block={block} components={components} />
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
