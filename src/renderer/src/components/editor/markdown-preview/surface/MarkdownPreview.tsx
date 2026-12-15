import { useCallback, useRef } from 'react'
import { VIRTUALIZED_SCROLL_ANCHOR_RECORD_EVENT } from '@/lib/list-interaction/virtualized-scrolling/useVirtualizedScrollAnchor'
import type { MarkdownDocument } from '../../../../../../shared/file-listing/file-document'
import { MarkdownPreviewSurface } from './MarkdownPreviewSurface'
import type { MarkdownPreviewProps } from '../render-tree/markdown-preview-types'
import type { MarkdownPreviewChatProps } from '@/components/inline-chat/markdown/rail'
import { useMarkdownPreviewAnnotationRenderers } from '../review/use-markdown-preview-annotation-renderers'
import { MarkdownPreviewAnnotationContext } from '../review/markdown-preview-annotation-context'
import { useMarkdownPreviewComponents } from '../render-tree/use-markdown-preview-components'
import { MarkdownPreviewImageContext } from '../render-tree/MarkdownPreviewImage'
import { useMarkdownPreviewFoundation } from './use-markdown-preview-foundation'
import { useMarkdownPreviewReviewActions } from '../review/use-markdown-preview-review-actions'
import { exceedsMarkdownRichModeSizeLimit } from '../../markdown/render-mode/markdown-rich-size-limit'
import { useMarkdownPreviewDocument } from '../document-worker/use-markdown-preview-document'
import { useMarkdownPreviewDocumentSearch } from '../search/use-markdown-preview-document-search'
import type { VirtualMarkdownPreviewNavigation } from '../viewport/use-markdown-preview-navigation'
import { useMarkdownPreviewViewport } from '../viewport/use-markdown-preview-viewport'
import { useMarkdownPreviewSelectionAgentActions } from '../../agent-selection/install-editor-selection-agent-actions'
import { useMarkdownPreviewInlineChatAnchors } from '@/components/inline-chat/surfaces/use-markdown-preview-inline-chat-anchors'

const EMPTY_MARKDOWN_DOCUMENTS: MarkdownDocument[] = []

export default function MarkdownPreview({
  content,
  filePath,
  sourceFileId = null,
  inlineChatFileId = null,
  inlineChatViewStateId = null,
  inlineChatBaselineText,
  inlineChatDisabled = false,
  inlineChatRequireProvenLiveDraft = false,
  sourceWorktreeId = null,
  sourceRelativePath = null,
  sourceRuntimeEnvironmentId = undefined,
  scrollCacheKey,
  initialAnchor = null,
  showTableOfContents = false,
  onCloseTableOfContents,
  markdownDocuments = EMPTY_MARKDOWN_DOCUMENTS,
  onOpenDocument,
  markdownAnnotationsEnabled = false
}: MarkdownPreviewProps & MarkdownPreviewChatProps): React.JSX.Element {
  const incomingLargePreview = exceedsMarkdownRichModeSizeLimit(content)
  const largeNavigationRef = useRef<VirtualMarkdownPreviewNavigation | null>(null)
  const foundation = useMarkdownPreviewFoundation({
    content,
    filePath,
    sourceFileId,
    sourceWorktreeId,
    sourceRuntimeEnvironmentId,
    showTableOfContents,
    markdownDocuments,
    markdownAnnotationsEnabled,
    largePreview: incomingLargePreview
  })
  const { rootRef } = foundation
  const largePreview = exceedsMarkdownRichModeSizeLimit(foundation.renderedContent)
  const recordBeforeSwap = useCallback(() => {
    rootRef.current?.dispatchEvent(new Event(VIRTUALIZED_SCROLL_ANCHOR_RECORD_EVENT))
  }, [rootRef])
  const documentState = useMarkdownPreviewDocument(
    foundation.renderedContent,
    largePreview,
    recordBeforeSwap
  )
  const annotationsEnabled = markdownAnnotationsEnabled && !documentState.refreshing
  const largeDocument = documentState.status === 'ready' ? documentState.document : null
  const largeClient = documentState.status === 'ready' ? documentState.client : null
  const documentSearch = useMarkdownPreviewDocumentSearch(largeClient, foundation, largePreview)
  const viewport = useMarkdownPreviewViewport({
    foundation,
    scrollCacheKey,
    initialAnchor,
    content,
    markdownAnnotationsEnabled: annotationsEnabled,
    largePreview,
    largeDocument,
    largeNavigationRef
  })
  const reviewActions = useMarkdownPreviewReviewActions({ foundation, viewport })
  const displayedContent =
    documentState.status === 'ready' ? documentState.content : foundation.renderedContent
  const annotationRenderers = useMarkdownPreviewAnnotationRenderers({
    foundation: { ...foundation, renderedContent: displayedContent },
    reviewActions,
    filePath,
    content: displayedContent,
    markdownAnnotationsEnabled
  })
  const { components, previewImageContext } = useMarkdownPreviewComponents({
    foundation,
    viewport,
    filePath,
    onOpenDocument
  })

  // The open file's own workspace and path, so folder workspaces get the action too.
  const chatWorktreeId = sourceWorktreeId
  const chatRelativePath = sourceRelativePath
  const selection = {
    rootRef: foundation.rootRef,
    content: displayedContent,
    relativePath: chatRelativePath,
    worktreeId: chatWorktreeId,
    viewStateId: inlineChatViewStateId,
    requireProvenLiveDraft: inlineChatRequireProvenLiveDraft,
    inlineChat: {
      ...((inlineChatFileId ?? sourceFileId) ? { fileId: inlineChatFileId ?? sourceFileId } : {}),
      ...(sourceFileId ? { sourceFileId } : {}),
      ...(sourceRuntimeEnvironmentId !== undefined
        ? { runtimeEnvironmentId: sourceRuntimeEnvironmentId }
        : {}),
      ...(inlineChatBaselineText !== undefined ? { baselineText: inlineChatBaselineText } : {}),
      ...(documentState.refreshing || inlineChatDisabled ? { disabled: true } : {})
    }
  }
  useMarkdownPreviewSelectionAgentActions(selection)
  useMarkdownPreviewInlineChatAnchors(
    {
      ...selection.inlineChat,
      fileId: inlineChatFileId ?? sourceFileId,
      viewStateId: inlineChatViewStateId,
      relativePath: chatRelativePath ?? '',
      worktreeId: chatWorktreeId,
      surfaceKind: 'markdown-preview',
      liveText: displayedContent,
      disabled:
        selection.inlineChat.disabled ||
        displayedContent !== content ||
        (largePreview && !largeDocument)
    },
    rootRef,
    foundation.bodyRef,
    largeNavigationRef
  )

  return (
    <MarkdownPreviewAnnotationContext value={annotationRenderers}>
      <MarkdownPreviewImageContext value={previewImageContext}>
        <MarkdownPreviewSurface
          largePreview={largePreview}
          documentState={documentState}
          documentSearch={documentSearch}
          largeNavigationRef={largeNavigationRef}
          scrollCacheKey={scrollCacheKey}
          foundation={foundation}
          viewport={viewport}
          reviewActions={reviewActions}
          components={components}
          filePath={filePath}
          showTableOfContents={showTableOfContents}
          onCloseTableOfContents={onCloseTableOfContents}
        />
      </MarkdownPreviewImageContext>
    </MarkdownPreviewAnnotationContext>
  )
}
