import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { toast } from 'sonner'
import { useDiffCommentView } from '../../../diff-comments/use-diff-comment-owner'
import { useDiffCommentDecorator } from '../../../diff-comments/useDiffCommentDecorator'
import { translate } from '@/i18n/i18n'
import { isDiffComment } from '@/lib/source-control/review/comments/diff-comment-compat'
import type { WorkspaceResource } from '@/lib/workspace/ownership/workspace-copy-owner'
import { useAppStore } from '@/store/index'
import type { DiffViewerProps } from './diff-viewer-props'

export function useDiffViewerComments(params: {
  worktreeId?: string
  noteSource: WorkspaceResource
  relativePath: string
  modifiedEditor: editor.ICodeEditor | null
  monacoModelIdentity: string
  limited: boolean
  onAddLineComment?: DiffViewerProps['onAddLineComment']
  commentableLineNumbers?: readonly number[]
  addLineCommentLabel?: string
  addLineCommentPlaceholder?: string
}): { pendingScrollForThisViewer: string | null } {
  const {
    worktreeId,
    noteSource,
    relativePath,
    modifiedEditor,
    monacoModelIdentity,
    limited,
    onAddLineComment,
    commentableLineNumbers,
    addLineCommentLabel,
    addLineCommentPlaceholder
  } = params

  const relativePathRef = useRef(relativePath)
  useLayoutEffect(() => {
    relativePathRef.current = relativePath
  }, [relativePath])

  // One read: the stable notes array and the copy it belongs to; filter below so unrelated writes don't invalidate.
  const { owner: commentOwner, comments: allDiffComments } = useDiffCommentView(
    worktreeId,
    noteSource
  )
  const addDiffComment = useAppStore((s) => s.addDiffComment)
  const deleteDiffComment = useAppStore((s) => s.deleteDiffComment)
  const updateDiffComment = useAppStore((s) => s.updateDiffComment)
  const scrollToDiffCommentId = useAppStore((s) => s.scrollToDiffCommentId)
  const setScrollToDiffCommentId = useAppStore((s) => s.setScrollToDiffCommentId)

  const diffComments = useMemo(
    () => (allDiffComments ?? []).filter((c) => c.filePath === relativePath && isDiffComment(c)),
    [allDiffComments, relativePath]
  )
  const hasLineCommentAction = Boolean(worktreeId || onAddLineComment)

  // Forward only owned notes so viewers cannot race to acknowledge another surface’s request.
  const pendingScrollForThisViewer = useMemo(() => {
    if (!worktreeId || !scrollToDiffCommentId) {
      return null
    }
    return diffComments.some((c) => c.id === scrollToDiffCommentId) ? scrollToDiffCommentId : null
  }, [scrollToDiffCommentId, diffComments, worktreeId])

  const handleCreateComment = useCallback(
    async ({
      lineNumber,
      startLine,
      body
    }: {
      lineNumber: number
      startLine?: number
      body: string
    }): Promise<boolean> => {
      if (onAddLineComment) {
        return onAddLineComment({ lineNumber, startLine, body })
      }
      if (!worktreeId) {
        return false
      }
      const result = await (commentOwner
        ? addDiffComment(commentOwner, {
            worktreeId,
            filePath: relativePathRef.current,
            source: 'diff',
            startLine,
            lineNumber,
            body,
            side: 'modified'
          })
        : null)
      if (!result) {
        toast.error(
          translate('auto.components.editor.diffCommentSaveFailed', 'Failed to save comment')
        )
      }
      return Boolean(result)
    },
    [commentOwner, addDiffComment, onAddLineComment, worktreeId]
  )

  useDiffCommentDecorator({
    captureCreateComment: !onAddLineComment,
    commentOwner,
    editor: hasLineCommentAction ? modifiedEditor : null,
    monacoModelIdentity,
    filePath: relativePath,
    worktreeId: worktreeId ?? '',
    comments: worktreeId ? diffComments : [],
    commentableLineNumbers,
    addButtonLabel: addLineCommentLabel,
    addNoteShortcutEnabled: hasLineCommentAction,
    onCreateComment: handleCreateComment,
    draftPlaceholder: addLineCommentPlaceholder,
    draftSubmitLabel: addLineCommentLabel,
    canOpenDraft: !limited && (commentOwner !== null || Boolean(onAddLineComment)),
    onDeleteComment: (id) => {
      if (worktreeId) {
        void (commentOwner && deleteDiffComment(commentOwner, id))
      }
    },
    onUpdateComment: worktreeId
      ? (id, body) =>
          commentOwner ? updateDiffComment(commentOwner, id, body) : Promise.resolve(false)
      : undefined,
    pendingScrollCommentId: pendingScrollForThisViewer,
    onPendingScrollConsumed: () => setScrollToDiffCommentId(null)
  })

  return { pendingScrollForThisViewer }
}
