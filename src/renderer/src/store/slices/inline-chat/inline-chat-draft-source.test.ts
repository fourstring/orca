import { expect, it } from 'vitest'
import { shallow } from 'zustand/shallow'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import type { OpenFile } from '../editor/types/open-file'
import { createTestStore, seedStore } from '../../testing/app-store-test-fixture'
import { makeTabGroup, makeUnifiedTab } from '../tabs/tab-group.test-fixture'
import { makeWorktree } from '../worktrees/worktree.test-fixture'
import {
  selectScopedEditorDraftsForOpenFile,
  type ScopedEditorDraftsStoreState
} from './inline-chat-draft-source'
import type { InlineChatComposerState, OpenInlineChatDraftInput } from './inline-chat-store-types'

it('keeps a visible or hidden retry bound to its own selection across two views of one file', () => {
  const store = createTestStore()
  const { getState, setState } = store
  const worktreeId = composeWorktreeId('repo1', '/repo1')
  const worktree = makeWorktree({
    id: worktreeId,
    repoId: 'repo1',
    path: '/repo1',
    hostId: 'local'
  })
  const tabs = ['one', 'two'].map((id) =>
    makeUnifiedTab({
      id,
      worktreeId,
      groupId: `group-${id}`,
      entityId: 'file',
      contentType: 'editor'
    })
  )
  seedStore(store, {
    activeView: 'terminal',
    activeWorktreeId: worktreeId,
    worktreesByRepo: { repo1: [worktree] },
    activeGroupIdByWorktree: { [worktreeId]: 'group-one' },
    unifiedTabsByWorktree: { [worktreeId]: tabs },
    groupsByWorktree: {
      [worktreeId]: tabs.map(({ id, groupId }) =>
        makeTabGroup({ id: groupId, worktreeId, activeTabId: id, tabOrder: [id] })
      )
    }
  })
  const selection: OpenInlineChatDraftInput = {
    hostId: 'local',
    worktree: worktreeId,
    worktreeId,
    fileId: 'file',
    filePath: 'doc.md',
    surfaceKind: 'monaco-file',
    viewTarget: { kind: 'working-tree', headSha: null },
    selectedRawText: 'cached',
    range: { startLine: 1, startCol: 1, endLine: 1, endCol: 7 }
  }
  const composer: InlineChatComposerState = {
    text: 'why [Image #1]',
    paths: ['a.png', 'notes.md'],
    agent: 'codex',
    permission: 'ask',
    attempt: { clientOperationId: 'create', clientMessageId: 'message', pending: false }
  }
  const second = {
    ...selection,
    draftId: 'second',
    selectedRawText: 'document',
    range: { startLine: 1, startCol: 8, endLine: 1, endCol: 16 }
  }
  getState().openInlineChatDraft({ ...selection, draftId: 'first', composer }, 'one')
  const first = getState().inlineChatFloatingWindow
  expect(first?.rememberedOwner?.editorTabId).toBe('one')
  getState().openInlineChatDraft(second, 'two')
  expect(getState().inlineChatFloatingWindow).toBe(first)
  setState({ activeGroupIdByWorktree: { [worktreeId]: 'group-two' } })
  getState().openInlineChatDraft(second, 'two')
  expect(getState().inlineChatFloatingWindow).toBe(first)
  getState().hideInlineChatFloatingWindowForFile('file')
  const hidden = getState().inlineChatHiddenByFileId.file
  getState().openInlineChatDraft(second, 'two')
  expect(getState().inlineChatHiddenByFileId.file).toBe(hidden)
  expect(getState().inlineChatFloatingWindow).toBeNull()
  setState({ activeGroupIdByWorktree: { [worktreeId]: 'group-one' } })
  getState().restoreInlineChatFloatingWindowForFile('file')
  expect(getState().inlineChatFloatingWindow).toMatchObject({
    draftId: 'first',
    composerId: first?.composerId,
    composer,
    selectedRawText: 'cached',
    range: selection.range,
    rememberedOwner: { editorTabId: 'one' }
  })
})

function makeScopedOpenFile(
  overrides: Partial<OpenFile> & Pick<OpenFile, 'id' | 'relativePath'>
): OpenFile {
  return {
    filePath: `/repo/${overrides.relativePath}`,
    worktreeId: 'repo-1::/repo',
    language: 'markdown',
    isDirty: false,
    mode: 'edit',
    ...overrides
  }
}

function makeScopedDraftState(
  partial: Partial<ScopedEditorDraftsStoreState> = {}
): ScopedEditorDraftsStoreState {
  return {
    repos: [{ id: 'repo-1', path: '/repo', executionHostId: 'local' }],
    worktreesByRepo: {},
    openFiles: [],
    editorDrafts: {},
    ...partial
  }
}

it('selectScopedEditorDraftsForOpenFile preserves shallow identity on unrelated edits and tracks verified Markdown sources and split siblings', () => {
  const activeFile = makeScopedOpenFile({
    id: 'file-a',
    relativePath: 'src/a.ts',
    language: 'typescript'
  })
  const fileB = makeScopedOpenFile({
    id: 'file-b',
    relativePath: 'src/b.ts',
    language: 'typescript'
  })
  const before = selectScopedEditorDraftsForOpenFile(
    makeScopedDraftState({
      openFiles: [activeFile, fileB],
      editorDrafts: { 'file-a': 'const a = 1', 'file-b': 'const b = 1' }
    }),
    activeFile
  )
  const after = selectScopedEditorDraftsForOpenFile(
    makeScopedDraftState({
      openFiles: [activeFile, fileB],
      editorDrafts: { 'file-a': 'const a = 1', 'file-b': 'const b = 2' }
    }),
    activeFile
  )
  expect(before).toEqual({ 'file-a': 'const a = 1' })
  expect(shallow(before, after)).toBe(true)

  const emptyBefore = selectScopedEditorDraftsForOpenFile(
    makeScopedDraftState({ openFiles: [activeFile, fileB], editorDrafts: { 'file-b': 'v1' } }),
    activeFile
  )
  const emptyAfter = selectScopedEditorDraftsForOpenFile(
    makeScopedDraftState({ openFiles: [activeFile, fileB], editorDrafts: { 'file-b': 'v2' } }),
    activeFile
  )
  expect(emptyBefore).toBe(emptyAfter)

  const previewLinked = makeScopedOpenFile({
    id: 'preview-linked',
    relativePath: 'docs/guide.md',
    mode: 'markdown-preview',
    markdownPreviewSourceFileId: 'edit-linked'
  })
  const editLinked = makeScopedOpenFile({ id: 'edit-linked', relativePath: 'docs/guide.md' })
  const editLinkedSibling = makeScopedOpenFile({
    id: 'edit-linked-split',
    relativePath: 'docs/guide.md'
  })
  const linkedState = makeScopedDraftState({
    openFiles: [previewLinked, editLinked, editLinkedSibling, fileB],
    editorBufferIdOf: { 'edit-linked': 'buf-1', 'edit-linked-split': 'buf-1' },
    editorBufferViews: { 'buf-1': ['edit-linked', 'edit-linked-split'] },
    editorDrafts: { 'edit-linked': '# v1', 'edit-linked-split': '# v1-split', 'file-b': 'ignored' }
  })
  const linkedBefore = selectScopedEditorDraftsForOpenFile(linkedState, previewLinked)
  expect(linkedBefore).toEqual({ 'edit-linked': '# v1', 'edit-linked-split': '# v1-split' })
  const linkedAfter = selectScopedEditorDraftsForOpenFile(
    {
      ...linkedState,
      editorDrafts: { ...linkedState.editorDrafts, 'edit-linked-split': '# v2-split' }
    },
    previewLinked
  )
  expect(shallow(linkedBefore, linkedAfter)).toBe(false)

  const previewPathMatched = makeScopedOpenFile({
    id: 'preview-path',
    relativePath: 'README.md',
    mode: 'markdown-preview',
    runtimeEnvironmentId: 'local'
  })
  const sameHostEdit = makeScopedOpenFile({
    id: 'readme-edit-local',
    relativePath: 'README.md',
    runtimeEnvironmentId: 'local'
  })
  const wrongHostEdit = makeScopedOpenFile({
    id: 'readme-edit-remote',
    relativePath: 'README.md',
    runtimeEnvironmentId: 'ssh:remote'
  })
  expect(
    selectScopedEditorDraftsForOpenFile(
      makeScopedDraftState({
        openFiles: [previewPathMatched, sameHostEdit, wrongHostEdit],
        editorDrafts: { 'readme-edit-local': '# local', 'readme-edit-remote': '# remote' }
      }),
      previewPathMatched
    )
  ).toEqual({ 'readme-edit-local': '# local' })
})
