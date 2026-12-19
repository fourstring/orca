import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { toast } from 'sonner'
import { pathSpellingMatcher } from '../../../../../../shared/git/status/git-path-decoration'
import { translate } from '@/i18n/i18n'
import { isDiffComment } from '@/lib/source-control/review/comments/diff-comment-compat'
import type { WorkspaceResource } from '@/lib/workspace/ownership/workspace-copy-owner'
import { lazyWorktreeHostFoldsUnicodeSpellings } from '@/runtime/hosts/platform/worktree-host-folds-unicode-spellings'
import { appStoreActions } from '@/store/actions'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useDiffCommentView } from '../../../diff-comments/use-diff-comment-owner'
import { useDiffCommentDecorator } from '../../../diff-comments/useDiffCommentDecorator'

export function useDiffViewerComments(params: {
  worktreeId?: string
  noteSource: WorkspaceResource
  relativePath: string
  modifiedEditor: editor.IStandaloneCodeEditor | null
  monacoModelIdentity: string
  limited: boolean
  onAddLineComment?: (args: {
    lineNumber: number
    startLine?: number
    body: string
  }) => Promise<boolean>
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
  // One read: the stable notes array and the copy it belongs to; filter below so unrelated writes don't invalidate.
  const { owner: commentOwner, comments: allDiffComments } = useDiffCommentView(
    worktreeId,
    noteSource
  )
  const { addDiffComment, deleteDiffComment, updateDiffComment, setScrollToDiffCommentId } =
    appStoreActions
  const scrollToDiffCommentId = useAppStoreKey('scrollToDiffCommentId')
  const diffComments = useMemo(() => {
    const matchesPath = pathSpellingMatcher(
      relativePath,
      lazyWorktreeHostFoldsUnicodeSpellings(worktreeId ?? null)
    )
    return (allDiffComments ?? []).filter((c) => isDiffComment(c) && matchesPath(c.filePath))
  }, [allDiffComments, relativePath, worktreeId])

  const hasLineCommentAction = Boolean(worktreeId || onAddLineComment)
  const relativePathRef = useRef(relativePath)
  useLayoutEffect(() => {
    relativePathRef.current = relativePath
  }, [relativePath])

  // Forward only owned notes so viewers cannot race to acknowledge another surface's request.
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

  // Only local diffs can edit notes; gate the decorator on a valid comment target.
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
    // Notes of an unknown copy can't be added to; hosted review comments have no local copy.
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
