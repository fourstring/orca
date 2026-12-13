import type React from 'react'
import type { MarkdownDocument } from '../../../../../../shared/file-listing/file-document'
import type { EditorFileOperationProvenance } from '@/lib/editor/file-operations/editor-file-operation-provenance'

export type RichMarkdownEditorProps = {
  fileId: string
  viewStateId: string
  content: string
  filePath: string
  worktreeId: string
  externalSshTargetId?: string
  runtimeEnvironmentId?: string | null
  /** The tab's captured owner; with the fields above it names the copy whose notes show. */
  operationProvenance?: EditorFileOperationProvenance
  scrollCacheKey: string
  onContentChange: (content: string) => void
  onDirtyStateHint: (dirty: boolean) => void
  onSave: (content: string) => void
  onOpenDocLink?: (target: string) => void
  markdownDocuments?: MarkdownDocument[]
  showTableOfContents?: boolean
  onCloseTableOfContents?: () => void
  markdownAnnotationsEnabled?: boolean
  markdownAnnotationFilePath?: string
  markdownSourceLineOffset?: number
  markdownReviewContent?: string
  baselineContent?: string
  inlineChatDisabled?: boolean
  inlineChatRequireProvenLiveDraft?: boolean
  // Show stripped front matter below the toolbar without giving it to the rich editor.
  headerSlot?: React.ReactNode
}

export function buildRichMarkdownAgentSelectionOptions(
  props: Pick<
    RichMarkdownEditorProps,
    | 'fileId'
    | 'filePath'
    | 'worktreeId'
    | 'viewStateId'
    | 'runtimeEnvironmentId'
    | 'markdownAnnotationFilePath'
    | 'baselineContent'
    | 'inlineChatDisabled'
    | 'inlineChatRequireProvenLiveDraft'
  >,
  review: { readonly markdownSourceLineOffsetRef: { readonly current: number } },
  markdownSource: string,
  pending: {
    readonly flushPendingSerialization: () => boolean
    readonly serializeTimerRef: { readonly current: number | null }
  }
) {
  return {
    filePath: props.filePath,
    worktreeId: props.worktreeId,
    viewStateId: props.viewStateId,
    markdownAnnotationFilePath: props.markdownAnnotationFilePath,
    review,
    markdownSource,
    flushPendingEdit: () => !pending.flushPendingSerialization(),
    hasPendingEdit: () => pending.serializeTimerRef.current !== null,
    requireProvenLiveDraft: props.inlineChatRequireProvenLiveDraft,
    inlineChat: {
      fileId: props.fileId,
      runtimeEnvironmentId: props.runtimeEnvironmentId,
      baselineText: props.baselineContent ?? null,
      disabled: props.inlineChatDisabled === true
    }
  }
}
