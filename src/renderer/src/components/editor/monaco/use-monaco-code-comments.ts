import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { toast } from 'sonner'
import { useDiffCommentView } from '../../diff-comments/use-diff-comment-owner'
import { useDiffCommentDecorator } from '../../diff-comments/useDiffCommentDecorator'
import { translate } from '@/i18n/i18n'
import { isDiffComment } from '@/lib/source-control/review/comments/diff-comment-compat'
import type { WorkspaceResource } from '@/lib/workspace/ownership/workspace-copy-owner'
import { useAppStore } from '@/store/index'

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
  const addDiffComment = useAppStore((s) => s.addDiffComment)
  const deleteDiffComment = useAppStore((s) => s.deleteDiffComment)
  const updateDiffComment = useAppStore((s) => s.updateDiffComment)
  const scrollToDiffCommentId = useAppStore((s) => s.scrollToDiffCommentId)
  const setScrollToDiffCommentId = useAppStore((s) => s.setScrollToDiffCommentId)

  const codeComments = useMemo(
    () => (allDiffComments ?? []).filter((c) => c.filePath === relativePath && isDiffComment(c)),
    [allDiffComments, relativePath]
  )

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
