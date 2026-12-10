import { detectLanguage } from '../../../../../shared/editor-language/editor-language-detect'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import { parseWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import {
  diffCommentSendKey,
  isNoteInFlight
} from '@/components/notes/delivery/notes-send-in-flight'
import {
  isMarkdownReviewNotesEnabled,
  withoutMarkdownReviewNotes
} from '@/lib/editor/markdown/review-notes/markdown-review-notes-setting'
import { joinPath } from '@/lib/path'
import {
  afterPendingEntityTabs,
  hasPendingEntityTab
} from '@/runtime/workspace-layout/intents/layout-owner-pending-tabs'
import { selectKnownWorktreeById } from '../../workspaces/selection/known-worktree-selection'
import type { AppState } from '../../types'
import { selectDiffCommentView } from '../diff-comments/diff-comment-owner'
import { combinedUncommittedDiffId } from '../editor/git/open-combined-diff'
import { editorOpenOwner } from '../editor/git/editor-open-owner'
import { isEditorTabContentType } from '../editor/tabs/editor-tab-content-type'
import { editorViewTab } from '../editor/tabs/editor-view-placement'
import type { OpenFile } from '../editor/types/open-file'
import type { UISliceGet, UISliceSet } from './ui-slice-contract'

const COMBINED_DIFF_SOURCES = new Set([
  'combined-all',
  'combined-uncommitted',
  'combined-branch',
  'combined-commit'
])

function isHeaderReviewNotesEligibleFile(state: AppState, file: OpenFile): boolean {
  if (file.mode === 'diff') {
    return file.diffSource !== undefined && !COMBINED_DIFF_SOURCES.has(file.diffSource)
  }
  if (
    file.mode !== 'edit' ||
    file.liveTail === true ||
    file.lspExternalDefinitionToken ||
    file.csvPreviewOnly === true ||
    file.conflict?.kind === 'conflict-placeholder'
  ) {
    return false
  }
  if (state.editorViewMode[file.id] === 'changes') {
    return true
  }
  const language = detectLanguage(file.filePath)
  const mdMode = state.markdownViewMode[file.id]
  if (language === 'markdown') {
    return mdMode === 'source'
  }
  if (
    (language === 'svg' ||
      language === 'mermaid' ||
      language === 'csv' ||
      language === 'tsv' ||
      language === 'notebook') &&
    mdMode === 'rich'
  ) {
    return false
  }
  return true
}

function findActiveHeaderNotesFileTarget(
  state: AppState,
  worktreeId: string,
  unsentNotes: readonly DiffComment[]
): { fileId: string; tabId: string } | null {
  const groups = state.groupsByWorktree[worktreeId]
  const activeGroupId = state.activeGroupIdByWorktree[worktreeId] ?? groups?.[0]?.id
  const activeTabId = groups?.find((g) => g.id === activeGroupId)?.activeTabId
  if (!activeTabId) {
    return null
  }
  const activeTab = (state.unifiedTabsByWorktree[worktreeId] ?? []).find(
    (tab) => tab.id === activeTabId
  )
  if (!activeTab || !isEditorTabContentType(activeTab.contentType)) {
    return null
  }
  const activeFile = state.openFiles.find(
    (file) => file.id === activeTab.entityId && file.worktreeId === worktreeId
  )
  if (!activeFile || !isHeaderReviewNotesEligibleFile(state, activeFile)) {
    return null
  }
  if (!unsentNotes.some((note) => note.filePath === activeFile.relativePath)) {
    return null
  }
  return { fileId: activeFile.id, tabId: activeTab.id }
}

function openFirstFolderNoteFileForSendMenu(
  get: () => AppState,
  worktreeId: string,
  worktreePath: string,
  contentOwner: ReturnType<typeof editorOpenOwner>,
  unsentNotes: readonly DiffComment[]
): string | null {
  if (parseWorkspaceKey(worktreeId)?.type !== 'folder') {
    return null
  }
  const firstNote = unsentNotes[0]
  if (!firstNote) {
    return null
  }
  const absPath = joinPath(worktreePath, firstNote.filePath)
  const language = detectLanguage(firstNote.filePath)
  const state = get()
  const existing = state.openFiles.find(
    (file) =>
      file.worktreeId === worktreeId &&
      file.mode === 'edit' &&
      file.relativePath === firstNote.filePath
  )
  const existingTab = existing ? editorViewTab(state, existing.id) : undefined
  if (existing && existingTab) {
    if (language === 'markdown') {
      state.setMarkdownViewMode(existing.id, 'source')
    }
    state.setEditorViewMode(existing.id, 'edit')
    state.activateTab(existingTab.id, { worktreeId })
    state.setActiveFile(existing.id, worktreeId)
    return existing.id
  }
  const fileId = state.openFile({
    filePath: absPath,
    relativePath: firstNote.filePath,
    worktreeId,
    language,
    mode: 'edit',
    ...(contentOwner.runtimeEnvironmentId !== undefined
      ? { runtimeEnvironmentId: contentOwner.runtimeEnvironmentId }
      : {}),
    ...(contentOwner.externalSshTargetId !== undefined
      ? { externalSshTargetId: contentOwner.externalSshTargetId }
      : {}),
    ...(contentOwner.operationProvenance !== undefined
      ? { operationProvenance: contentOwner.operationProvenance }
      : {})
  })
  if (language === 'markdown') {
    get().setMarkdownViewMode(fileId, 'source')
  }
  get().setEditorViewMode(fileId, 'edit')
  return fileId
}

export function openDiffNotesSendMenuInActiveWorktree(set: UISliceSet, get: UISliceGet): boolean {
  const state = get()
  const worktreeId = state.activeWorktreeId
  if (!worktreeId) {
    return false
  }
  const worktree = selectKnownWorktreeById(state, worktreeId)
  if (!worktree) {
    return false
  }
  const contentOwner = editorOpenOwner(state, worktreeId)
  const changesId = combinedUncommittedDiffId(worktreeId, contentOwner)
  const changesFile = state.openFiles.find((file) => file.id === changesId)
  const { owner, comments } = selectDiffCommentView(state, worktreeId, changesFile ?? contentOwner)
  const visible =
    comments && !isMarkdownReviewNotesEnabled(state.settings)
      ? withoutMarkdownReviewNotes(comments)
      : comments
  const unsentNotes =
    owner && visible
      ? visible.filter((note) => !note.sentAt && !isNoteInFlight(diffCommentSendKey(owner, note)))
      : []
  if (unsentNotes.length === 0) {
    return false
  }

  const requestSendMenu = (targetFileId: string, knownTabId?: string): boolean => {
    const tabId = knownTabId ?? editorViewTab(get(), targetFileId)?.id
    if (!tabId) {
      return false
    }
    const nonce = (get().diffNotesSendMenuOpenRequest?.nonce ?? 0) + 1
    set({
      diffNotesSendMenuOpenRequest: {
        worktreeId,
        fileId: targetFileId,
        tabId,
        nonce,
        issuedAt: Date.now()
      }
    })
    return true
  }

  const activeHeaderTarget = findActiveHeaderNotesFileTarget(state, worktreeId, unsentNotes)
  if (activeHeaderTarget) {
    get().setActiveFile(activeHeaderTarget.fileId, worktreeId)
    return requestSendMenu(activeHeaderTarget.fileId, activeHeaderTarget.tabId)
  }

  const folderFileId = openFirstFolderNoteFileForSendMenu(
    get,
    worktreeId,
    worktree.path,
    contentOwner,
    unsentNotes
  )
  if (folderFileId) {
    if (hasPendingEntityTab(worktreeId, folderFileId)) {
      afterPendingEntityTabs(worktreeId, folderFileId, () => requestSendMenu(folderFileId))
      return true
    }
    return requestSendMenu(folderFileId)
  }

  // Reopening an existing Changes tab would replace its entry snapshots and comparison.
  const changesTab = changesFile ? editorViewTab(state, changesId) : undefined
  if (changesTab) {
    get().activateTab(changesTab.id, { worktreeId })
    get().setActiveFile(changesId, worktreeId)
  } else {
    get().openAllDiffs(worktreeId, worktree.path)
  }
  // Switch on: main's frame draws the opened tab after this returns.
  if (hasPendingEntityTab(worktreeId, changesId)) {
    afterPendingEntityTabs(worktreeId, changesId, () => requestSendMenu(changesId))
    return true
  }
  return requestSendMenu(changesId)
}
