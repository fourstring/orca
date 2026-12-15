import {
  memo,
  useCallback,
  useEffect,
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
import { scrollMarkdownPreviewVirtualizer } from './markdown-preview-anchor-navigation'
import type { MarkdownPreviewSearchInstance } from '../search/markdown-preview-search'
import { useMarkdownPreviewSearchReveal } from '../search/use-markdown-preview-search-reveal'
import type {
  MarkdownPreviewDocument,
  MarkdownPreviewDocumentMatch,
  MarkdownPreviewRenderedBlock
} from '../document-worker/markdown-preview-document-types'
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

export function createMarkdownPreviewBlockReveal() {
  let pending: { id: string; finish: (found: boolean) => void } | undefined
  const cancel = () => pending?.finish(false)
  const scroll = (element: HTMLElement) => {
    revealMarkdownNavigationDetails(element)
    element.scrollIntoView({ block: 'center', inline: 'nearest' })
    return true
  }
  return {
    cancel,
    mounted(targets: Map<string, HTMLElement>) {
      const target = pending && targets.get(pending.id)
      if (target && pending) {
        pending.finish(scroll(target))
      }
    },
    reveal(
      id: string,
      element: HTMLElement | undefined,
      line: number,
      navigation: VirtualMarkdownPreviewNavigation | null
    ) {
      cancel()
      if (element?.isConnected) {
        return scroll(element)
      }
      if (!navigation) {
        return false
      }
      return new Promise<boolean>((resolve) => {
        const timer = window.setTimeout(cancel, 5000)
        pending = {
          id,
          finish(found) {
            window.clearTimeout(timer)
            pending = undefined
            resolve(found)
          }
        }
        if (!navigation.sourceLine(line)) {
          cancel()
        }
      })
    }
  }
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
  document: MarkdownPreviewDocument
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
  useMarkdownPreviewScrollAnchor({
    blocks: document.blocks,
    rootRef,
    virtualizer,
    scrollCacheKey,
    revision,
    scrollMarks,
    viewportReady
  })
  const revealSearchMatch = useMarkdownPreviewSearchReveal({
    client,
    query,
    activeMatch,
    blocks: rendered?.client === client ? rendered.blocks : null,
    components,
    viewportReady,
    rootRef,
    bodyRef,
    virtualizer,
    searchInstance,
    scrollMarks
  })
  useMarkdownPreviewNavigation({
    document,
    rootRef,
    bodyRef,
    virtualizer,
    navigationRef,
    revealSearchMatch,
    renderedBlocks: rendered?.client === client ? rendered.blocks : null,
    viewportReady,
    anchor,
    setAnchor,
    scrollMarks
  })

  const available = new Map(
    rendered?.client === client ? rendered.blocks.map((block) => [block.index, block] as const) : []
  )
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
