import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { toast } from 'sonner'
import { pathSpellingMatcher } from '../../../../../shared/git/status/git-path-decoration'
import { lazyWorktreeHostFoldsUnicodeSpellings } from '@/runtime/hosts/platform/worktree-host-folds-unicode-spellings'
import { useDiffCommentView } from '../../diff-comments/use-diff-comment-owner'
import { useDiffCommentDecorator } from '../../diff-comments/useDiffCommentDecorator'
import { translate } from '@/i18n/i18n'
import { isDiffComment } from '@/lib/source-control/review/comments/diff-comment-compat'
import type { WorkspaceResource } from '@/lib/workspace/ownership/workspace-copy-owner'
import { appStoreActions } from '@/store/actions'
import { useAppStoreKey } from '@/store/use-app-store-keys'

export function useMonacoCodeComments(params: {
  mountedEditor: editor.IStandaloneCodeEditor | null
  monacoModelIdentity: string
  relativePath: string
  worktreeId: string | undefined
  noteSource: WorkspaceResource
  enabled: boolean
}): void {
  const { mountedEditor, monacoModelIdentity, relativePath, worktreeId, noteSource, enabled } =
    params

  const relativePathRef = useRef(relativePath)
  useLayoutEffect(() => {
    relativePathRef.current = relativePath
  }, [relativePath])

  const { owner: commentOwner, comments: allDiffComments } = useDiffCommentView(
    worktreeId,
    noteSource
  )
  const { addDiffComment, deleteDiffComment, updateDiffComment, setScrollToDiffCommentId } =
    appStoreActions
  const scrollToDiffCommentId = useAppStoreKey('scrollToDiffCommentId')

  const codeComments = useMemo(() => {
    const matchesPath = pathSpellingMatcher(
      relativePath,
      lazyWorktreeHostFoldsUnicodeSpellings(worktreeId ?? null)
    )
    return (allDiffComments ?? []).filter((c) => isDiffComment(c) && matchesPath(c.filePath))
  }, [allDiffComments, relativePath, worktreeId])

  const isActive = enabled && Boolean(worktreeId && relativePath)

  const pendingScrollForThisEditor = useMemo(() => {
    if (!isActive || !scrollToDiffCommentId) {
      return null
    }
    return codeComments.some((c) => c.id === scrollToDiffCommentId) ? scrollToDiffCommentId : null
  }, [codeComments, isActive, scrollToDiffCommentId])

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
    [addDiffComment, commentOwner, worktreeId]
  )

  useDiffCommentDecorator({
    captureCreateComment: true,
    commentOwner,
    editor: isActive ? mountedEditor : null,
    monacoModelIdentity,
    filePath: relativePath,
    worktreeId: worktreeId ?? '',
    comments: isActive ? codeComments : [],
    addNoteShortcutEnabled: isActive,
    onCreateComment: handleCreateComment,
    canOpenDraft: isActive && commentOwner !== null,
    onDeleteComment: (id) => {
      if (worktreeId) {
        void (commentOwner && deleteDiffComment(commentOwner, id))
      }
    },
    onUpdateComment: worktreeId
      ? (id, body) =>
          commentOwner ? updateDiffComment(commentOwner, id, body) : Promise.resolve(false)
      : undefined,
    pendingScrollCommentId: pendingScrollForThisEditor,
    onPendingScrollConsumed: () => setScrollToDiffCommentId(null)
  })
}
