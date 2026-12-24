import { pathSpellingMatcher } from '../../../../../../shared/git/status/git-path-decoration'
import { lazyWorktreeHostFoldsUnicodeSpellings } from '@/runtime/hosts/platform/worktree-host-folds-unicode-spellings'
import { useAppStore } from '@/store'
import { useAppStateValue } from '@/store/retained-views/app-state-view'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import { useAppStoreEntry } from '@/store/use-app-store-keys'
import React, { useCallback, useMemo } from 'react'
import type { DiffComment } from '../../../../../../shared/file-review/diff-comment-types'
import { formatDiffComments } from '../../../../../../shared/file-review/diff-comments-format'
import { NotesSendMenu, type NotesSendMenuScope } from '../../review-note-delivery/NotesSendMenu'
import type { SendNotesButtonSize } from '../../review-note-delivery/SendNotesButton'
import {
  copyNotesText,
  diffNotesClearRequest,
  type NotesClearRequest,
  NotesMenuCopyClearItems,
  useClearNotesConfirm
} from '../../review-note-delivery/notes-copy-clear'
import { useTranslate } from '@/i18n/use-translate'
import { useUiLanguageRevision } from '@/i18n/use-ui-language-revision'

// Expire unconsumed keyboard requests so navigating away cannot reopen the menu on a later mount.
const OPEN_REQUEST_TTL_MS = 5000

export function DiffNotesSendMenu({
  owner,
  worktreeId,
  groupId,
  comments,
  filePath,
  showFileScope = false,
  triggerClassName,
  iconClassName = 'size-3.5',
  align = 'end',
  batch,
  requestClear,
  openRequestTabId,
  modeScopeId
}: {
  /** The copy `comments` were read from, so delivered notes clear there. */
  owner: DiffCommentOwner | null
  worktreeId: string
  groupId: string
  comments: readonly DiffComment[]
  filePath?: string
  showFileScope?: boolean
  triggerClassName?: string
  iconClassName?: string
  align?: 'start' | 'center' | 'end'
  /** The shared "Send N notes" button, with Copy and Clear for the file (or all notes) in its menu. */
  batch?: { size?: SendNotesButtonSize; flush?: boolean }
  requestClear?: (request: NotesClearRequest) => void
  openRequestTabId?: string
  /** Stable source editor/view identity so inactive-group clicks do not shift targetModeId. */
  modeScopeId?: string
}): React.JSX.Element {
  const t = useTranslate()
  const languageRevision = useUiLanguageRevision()
  const openRequest = useAppStateValue((s) =>
    openRequestTabId && s.diffNotesSendMenuOpenRequest?.tabId === openRequestTabId
      ? s.diffNotesSendMenuOpenRequest
      : null
  )
  // Enforce TTL when opening commits in NotesSendMenu; render-time clocks are stale or require polling.
  const claimOpenRequest = useCallback(
    () =>
      Boolean(
        openRequest && useAppStore.getState().consumeDiffNotesSendMenuOpenRequest(openRequest)
      ),
    [openRequest]
  )
  const unsentNotes = useMemo(() => comments.filter((comment) => !comment.sentAt), [comments])
  const fileNotes = useMemo(() => {
    if (!filePath) {
      return []
    }
    const matchesPath = pathSpellingMatcher(
      filePath,
      lazyWorktreeHostFoldsUnicodeSpellings(worktreeId)
    )
    return comments.filter((comment) => matchesPath(comment.filePath))
  }, [comments, filePath, worktreeId])
  const unsentFileNotes = useMemo(() => fileNotes.filter((comment) => !comment.sentAt), [fileNotes])
  const canSendFileScope = showFileScope && Boolean(filePath)
  const scopes = useMemo<NotesSendMenuScope<DiffComment>[]>(() => {
    const allNotesScope: NotesSendMenuScope<DiffComment> = {
      id: 'all',
      label: t('auto.components.editor.DiffNotesSendMenu.8b87612461', 'All unsent notes'),
      notes: unsentNotes,
      trackedNotes: comments,
      includesWholeOwner: true,
      formatPrompt: formatDiffComments,
      deliveryFormat: 'diff'
    }
    if (!canSendFileScope) {
      return [allNotesScope]
    }
    return [
      {
        id: 'file',
        label: t('auto.components.editor.DiffNotesSendMenu.f1aa04b5cf', 'This file'),
        notes: unsentFileNotes,
        trackedNotes: fileNotes,
        formatPrompt: formatDiffComments,
        deliveryFormat: 'diff'
      },
      allNotesScope
    ]
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- translate() reads the UI language implicitly.
  }, [canSendFileScope, comments, fileNotes, unsentFileNotes, unsentNotes, languageRevision, t])

  const clearConfirm = useClearNotesConfirm()
  const requestedNotes = canSendFileScope ? fileNotes : comments
  const menuFooter =
    batch && owner ? (
      <NotesMenuCopyClearItems
        onCopy={() => void copyNotesText(formatDiffComments(requestedNotes))}
        onClear={() =>
          (requestClear ?? clearConfirm.requestClear)(
            diffNotesClearRequest(owner, requestedNotes, canSendFileScope ? filePath : undefined)
          )
        }
      />
    ) : null

  const stableViewId = modeScopeId ?? openRequestTabId
  const viewTabGroupId = useAppStoreEntry(
    'unifiedTabsByWorktree',
    stableViewId ? worktreeId : null,
    (tabs) => tabs?.find((tab) => tab.id === stableViewId)?.groupId
  )
  const effectiveGroupId = viewTabGroupId ?? groupId
  return (
    <>
      <NotesSendMenu
        owner={owner}
        worktreeId={worktreeId}
        groupId={effectiveGroupId}
        modeIdParts={
          stableViewId
            ? ['diff-notes', worktreeId, stableViewId, filePath ?? 'all']
            : ['diff-notes', worktreeId, effectiveGroupId, filePath ?? 'all']
        }
        scopes={scopes}
        // File menus must not broaden delivery before the user enters All unsent notes.
        defaultScopeId={canSendFileScope ? 'file' : 'all'}
        triggerClassName={triggerClassName}
        iconClassName={iconClassName}
        align={align}
        batchTrigger={batch}
        menuFooter={menuFooter}
        openRequestNonce={openRequest?.nonce}
        openRequestExpiresAt={openRequest ? openRequest.issuedAt + OPEN_REQUEST_TTL_MS : null}
        onClaimOpenRequest={claimOpenRequest}
        onDelivered={(notes) =>
          void (owner && useAppStore.getState().clearDeliveredDiffComments(owner, notes))
        }
      />
      {batch && !requestClear ? clearConfirm.dialog : null}
    </>
  )
}
