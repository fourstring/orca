// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import {
  focusedInlineChatEditor,
  hasInlineChatFile,
  isInlineChatFrontOwner,
  resolveInlineChatTabWorkspaceId
} from '@/components/inline-chat/drawer-floating-guard'
import { useAppStore } from '@/store/index'
import { makeTabGroup, makeUnifiedTab } from '../tabs/tab-group.test-fixture'
import { makeWorktree } from '../worktrees/worktree.test-fixture'

describe('Quick Chat on child-worktree tabs placed in a Folder Workspace (#15)', () => {
  const initial = useAppStore.getState()
  const repoId = 'repo-child'
  const repoPath = '/workspace/child-repo'
  const childWorktreeId = composeWorktreeId(repoId, repoPath)
  const folderWorkspaceKey = 'folder:fw-1'

  afterEach(() => {
    useAppStore.setState(initial, true)
  })

  it('admits drafts, keeps ownership across focus/hide/restore, and separates tab placement from child worktree RPC ownership', () => {
    const childWorktree = makeWorktree({
      id: childWorktreeId,
      repoId,
      path: repoPath,
      hostId: 'local'
    })
    const folderTab = makeUnifiedTab({
      id: 'tab-child-in-folder',
      entityId: 'file-child-1',
      worktreeId: folderWorkspaceKey,
      groupId: 'grp-fw-1',
      contentType: 'editor',
      executionHostId: 'local'
    })
    const otherFolderTab = makeUnifiedTab({
      id: 'tab-other-in-folder',
      entityId: 'file-other-2',
      worktreeId: folderWorkspaceKey,
      groupId: 'grp-fw-1',
      contentType: 'editor',
      executionHostId: 'local'
    })

    useAppStore.setState({
      ...initial,
      activeView: 'terminal',
      activeWorkspaceKey: folderWorkspaceKey,
      activeWorktreeId: null,
      activeWorkspaceExecutionHostId: 'local',
      repos: [{ id: repoId, path: repoPath, displayName: 'child', addedAt: 0, badgeColor: '#000' }],
      worktreesByRepo: { [repoId]: [childWorktree] },
      groupsByWorktree: {
        [folderWorkspaceKey]: [
          makeTabGroup({
            id: 'grp-fw-1',
            worktreeId: folderWorkspaceKey,
            activeTabId: folderTab.id
          })
        ]
      },
      activeGroupIdByWorktree: { [folderWorkspaceKey]: 'grp-fw-1' },
      unifiedTabsByWorktree: { [folderWorkspaceKey]: [folderTab, otherFolderTab] },
      openFiles: [
        {
          id: 'file-child-1',
          filePath: `${repoPath}/src/app.ts`,
          relativePath: 'src/app.ts',
          worktreeId: childWorktreeId,
          language: 'typescript',
          isDirty: false,
          mode: 'edit'
        }
      ],
      inlineChatFloatingWindow: null,
      inlineChatHiddenByFileId: {}
    })

    const stateBefore = useAppStore.getState()
    expect(
      resolveInlineChatTabWorkspaceId(
        stateBefore,
        'file-child-1',
        'local',
        childWorktreeId,
        folderTab.id
      )
    ).toBe(folderWorkspaceKey)

    // 1. Open Quick Chat draft on the child-worktree file hosted inside the Folder Workspace.
    stateBefore.openInlineChatDraft(
      {
        hostId: 'local',
        worktree: repoPath,
        worktreeId: childWorktreeId,
        fileId: 'file-child-1',
        filePath: 'src/app.ts',
        viewTarget: { kind: 'working-tree', headSha: null },
        surfaceKind: 'monaco-file',
        range: { startLine: 3, startCol: 1, endLine: 4, endCol: 1 },
        selectedRawText: 'const x = 1'
      },
      folderTab.id
    )

    const opened = useAppStore.getState().inlineChatFloatingWindow
    expect(opened).not.toBeNull()
    expect(opened?.worktreeId).toBe(childWorktreeId)
    expect(opened?.tabWorkspaceId).toBe(folderWorkspaceKey)
    expect(opened?.rememberedOwner?.editorTabId).toBe(folderTab.id)
    expect(opened?.rememberedOwner?.tabWorkspaceId).toBe(folderWorkspaceKey)

    // 2. Front-owner guard recognizes the Folder Workspace tab, hides when switching away, and restores when returning.
    const frontInFolder = focusedInlineChatEditor(useAppStore.getState())
    expect(isInlineChatFrontOwner(frontInFolder, opened!, 'file-child-1')).toBe(true)
    expect(hasInlineChatFile(useAppStore.getState(), 'file-child-1', opened!)).toBe(true)

    // Switching to another tab inside the Folder Workspace no longer matches front owner.
    useAppStore.setState({
      groupsByWorktree: {
        [folderWorkspaceKey]: [
          makeTabGroup({
            id: 'grp-fw-1',
            worktreeId: folderWorkspaceKey,
            activeTabId: otherFolderTab.id
          })
        ]
      }
    })
    expect(
      isInlineChatFrontOwner(
        focusedInlineChatEditor(useAppStore.getState()),
        opened!,
        'file-child-1'
      )
    ).toBe(false)

    // Hide while switching away, then restore when returning to the Folder Workspace tab.
    useAppStore.getState().hideInlineChatFloatingWindowForFile('file-child-1', {
      editorTabId: folderTab.id,
      tabWorkspaceId: folderWorkspaceKey,
      path: repoPath
    })
    expect(useAppStore.getState().inlineChatFloatingWindow).toBeNull()
    expect(useAppStore.getState().inlineChatHiddenByFileId['file-child-1']?.tabWorkspaceId).toBe(
      folderWorkspaceKey
    )

    useAppStore.setState({
      groupsByWorktree: {
        [folderWorkspaceKey]: [
          makeTabGroup({
            id: 'grp-fw-1',
            worktreeId: folderWorkspaceKey,
            activeTabId: folderTab.id
          })
        ]
      }
    })
    useAppStore.getState().restoreInlineChatFloatingWindowForFile('file-child-1')
    const restored = useAppStore.getState().inlineChatFloatingWindow
    expect(restored?.worktreeId).toBe(childWorktreeId)
    expect(restored?.tabWorkspaceId).toBe(folderWorkspaceKey)
    expect(
      isInlineChatFrontOwner(
        focusedInlineChatEditor(useAppStore.getState()),
        restored!,
        'file-child-1'
      )
    ).toBe(true)

    // 3. Closing the tab on the Folder Workspace (or a host mismatch on the tab) invalidates hasInlineChatFile.
    useAppStore.setState({
      unifiedTabsByWorktree: {
        [folderWorkspaceKey]: [
          { ...folderTab, executionHostId: 'runtime:other-host' },
          otherFolderTab
        ]
      }
    })
    expect(hasInlineChatFile(useAppStore.getState(), 'file-child-1', restored!)).toBe(false)

    useAppStore.setState({
      unifiedTabsByWorktree: { [folderWorkspaceKey]: [otherFolderTab] }
    })
    expect(hasInlineChatFile(useAppStore.getState(), 'file-child-1', restored!)).toBe(false)
  })
})
