import { expect, it } from 'vitest'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import { createTestStore, seedStore } from '../../testing/app-store-test-fixture'
import { makeTabGroup, makeUnifiedTab } from '../tabs/tab-group.test-fixture'
import { makeWorktree } from '../worktrees/worktree.test-fixture'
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
