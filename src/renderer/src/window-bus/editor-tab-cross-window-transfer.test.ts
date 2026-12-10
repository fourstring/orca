// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  lockAuxiliaryDeckPersistence,
  unlockAuxiliaryDeckPersistence
} from '@/app-shell/multi-window/auxiliary-deck-persistence-gate'
import {
  holdEditorBytesEdits,
  releaseEditorBytesEdits
} from '@/components/editor/save/bytes/editor-bytes-documents'
import { registerEditorFrameFlush } from '@/components/editor/save/flush/editor-pending-flush'
import {
  makeFolderWorkspace,
  makeRepo,
  makeWorktree
} from '@/components/worktree-jump/worktree-jump-palette-test-fixtures'
import { useAppStore } from '@/store/index'
import { encodeAuxiliaryEditorDeckRecord } from '../../../shared/multi-window/auxiliary-editor-deck-types'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import {
  EDITOR_TAB_TRANSFER_RECEIVE_METHOD,
  EDITOR_TAB_TRANSFER_RPC_NAMESPACE,
  EDITOR_TAB_TRANSFER_SYNC_DRAFT_METHOD,
  handleReceiveMovedEditorTab,
  isTransferableEditorFileTab,
  moveEditorTabToOtherWindow,
  parseMovedEditorTabPayload,
  type MovedEditorTabPayload
} from './editor-tab-cross-window-transfer'
import { isKnownPrimaryWorkspace } from './right-sidebar-delegation-payload-parsers'
import { installLoopbackWindowBusForTests } from './window-bus-client'
import { startWorkbenchDirtyBufferLeasePublisher } from './workbench-dirty-buffer-lease-publisher'
import {
  seedAuxiliaryWorkspaceContextAtStartup,
  useAuxiliaryWorkspaceContextStore
} from './workspace-context-sync'

describe('editor-tab-cross-window-transfer invariants', () => {
  const originalWindowsApi = window.api?.windows
  const originalFsApi = window.api?.fs
  const originalGhApi = window.api?.gh
  let restoreLoopback: (() => void) | null = null

  const stubWindowRole = (role: 'primary' | 'auxiliary-workbench') => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub mirrors multi-window-bridge.ts (canDetachWindows is true only in primary).
    const stubWindows = {
      ...window.api?.windows,
      canDetachWindows: role === 'primary',
      patchAuxiliaryUI: vi.fn().mockResolvedValue(undefined),
      bootstrap: {
        windowId: role === 'primary' ? 'win_primary' : 'win_aux',
        role,
        slotKey: role === 'primary' ? 'primary' : 'right-sidebar',
        surfaceKind: role === 'primary' ? null : 'right-sidebar',
        initialTheme: 'dark'
      }
    } as Window['api']['windows']
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub supplies gh namespace so setActiveWorktree PR refresh check does not throw in happy-dom.
    const stubGh = { ...window.api?.gh } as Window['api']['gh']
    window.api = { ...window.api, windows: stubWindows, gh: stubGh }
  }

  const seedRepoAndWorktree = (
    id = 'wt-1',
    path = '/repo',
    extras?: Partial<ReturnType<typeof useAppStore.getState>>
  ) => {
    const repo = { ...makeRepo(), id: 'repo-1', path }
    const wt = makeWorktree(id, id, { repoId: 'repo-1', path })
    useAppStore.setState({
      repos: [repo],
      worktreesByRepo: { 'repo-1': [wt] },
      activeRepoId: 'repo-1',
      activeWorktreeId: id,
      activeView: 'terminal',
      workspaceSessionReady: true,
      ...extras
    })
  }

  afterEach(() => {
    restoreLoopback?.()
    restoreLoopback = null
    unlockAuxiliaryDeckPersistence('right-sidebar', {
      deckOpenFilesByWorkspace: {},
      deckActiveFileByWorkspace: {},
      deckTabsByWorkspace: {},
      deckGroupsByWorkspace: {},
      deckLayoutsByWorkspace: {},
      deckActiveGroupByWorkspace: {}
    })
    useAuxiliaryWorkspaceContextStore.setState({
      context: {
        binding: { mode: 'follow' },
        effectiveWorktreeId: null,
        effectiveExecutionHostId: null
      },
      primaryReadyWorktreeId: null,
      primaryReadyExecutionHostId: null,
      receivedLivePrimaryContext: false,
      seededFromStartup: false
    })
    useAppStore.setState({
      repos: [],
      worktreesByRepo: {},
      folderWorkspaces: [],
      projectGroups: [],
      openFiles: [],
      editorDrafts: {},
      editorCursorLine: {},
      markdownViewMode: {},
      markdownFrontmatterVisible: {},
      markdownTableOfContentsVisible: {},
      unifiedTabsByWorktree: {},
      groupsByWorktree: {},
      layoutByWorktree: {},
      activeGroupIdByWorktree: {},
      activeTabIdByWorktree: {},
      tabsByWorktree: {},
      browserTabsByWorktree: {},
      activeFileId: null,
      activeFileIdByWorktree: {},
      activeWorktreeId: null,
      activeWorkspaceExecutionHostId: null,
      recentlyClosedEditorTabsByWorktree: {},
      recentlyClosedTabKindsByWorktree: {},
      workspaceSessionReady: false
    })
    if (window.api) {
      Object.assign(window.api, {
        windows: originalWindowsApi,
        fs: originalFsApi,
        gh: originalGhApi
      })
    }
  })

  it('enforces strict allowlist payload parsing and rejects arrays, html-preview, simulator, and non-file views', () => {
    expect(parseMovedEditorTabPayload([])).toBeNull()
    expect(parseMovedEditorTabPayload({ file: [], placementWorkspaceId: 'wt-1' })).toBeNull()
    expect(
      parseMovedEditorTabPayload({
        file: {
          filePath: 'html-preview::1',
          relativePath: 'preview',
          worktreeId: 'wt-1',
          language: 'html',
          mode: 'edit'
        },
        placementWorkspaceId: 'wt-1'
      })
    ).toBeNull()
    expect(
      parseMovedEditorTabPayload({
        file: {
          filePath: '/repo/a.ts',
          relativePath: 'a.ts',
          worktreeId: 'wt-1',
          language: 'typescript',
          mode: 'edit'
        },
        reopenId: 'html-preview::1',
        placementWorkspaceId: 'wt-1'
      })
    ).toBeNull()
    expect(
      parseMovedEditorTabPayload({
        file: {
          filePath: 'check-1',
          relativePath: 'CI',
          worktreeId: 'wt-1',
          language: 'plaintext',
          mode: 'check-details',
          checkRunDetails: {}
        },
        placementWorkspaceId: 'wt-1'
      })
    ).toBeNull()
    expect(
      parseMovedEditorTabPayload({
        file: {
          filePath: '/repo',
          relativePath: 'All Changes',
          worktreeId: 'wt-1',
          language: 'plaintext',
          mode: 'diff',
          diffSource: 'combined-all'
        },
        placementWorkspaceId: 'wt-1'
      })
    ).toBeNull()
    expect(
      parseMovedEditorTabPayload({
        file: {
          filePath: '/repo/a.ts',
          relativePath: 'a.ts',
          worktreeId: 'wt-1',
          language: 'typescript',
          mode: 'diff',
          diffSource: 'branch',
          branchCompare: { bad: true }
        },
        placementWorkspaceId: 'wt-1'
      })
    ).toBeNull()

    const parsed = parseMovedEditorTabPayload({
      file: {
        id: 'stale-id',
        isDirty: true,
        filePath: '/repo/README.md',
        relativePath: 'README.md',
        worktreeId: 'wt-1',
        language: 'markdown',
        mode: 'edit',
        operationProvenance: { ownershipProjection: 'explicit' },
        mirroredFromRuntimeSession: true,
        pendingOwnerMigration: true,
        pendingSelfMoveEcho: { operationId: 'op-1', targetPath: '/repo/README.md' },
        unexpectedExtra: 'should-be-dropped'
      },
      placementWorkspaceId: 'wt-1',
      dirtyDraftContent: '# draft',
      isPinned: true
    })
    expect(parsed).not.toBeNull()
    expect(parsed?.file).not.toHaveProperty('id')
    expect(parsed?.file).not.toHaveProperty('isDirty')
    expect(parsed?.file).not.toHaveProperty('operationProvenance')
    expect(parsed?.file).not.toHaveProperty('unexpectedExtra')

    stubWindowRole('auxiliary-workbench')
    expect(
      isTransferableEditorFileTab(
        {
          id: '/repo/a.ts',
          filePath: '/repo/a.ts',
          language: 'ts',
          worktreeId: 'wt-1',
          mode: 'edit'
        },
        'wt-1',
        'to-primary'
      )
    ).toBe(true)
    expect(
      isTransferableEditorFileTab(
        {
          id: 'check-1',
          filePath: 'check-1',
          language: 'plaintext',
          worktreeId: 'wt-1',
          mode: 'check-details'
        },
        'wt-1',
        'to-primary'
      )
    ).toBe(false)
  })

  it('never deletes untouched untitled placeholders from disk when fs.stat reports 0 bytes', async () => {
    const loopback = installLoopbackWindowBusForTests()
    restoreLoopback = loopback.restore
    const statSpy = vi
      .fn()
      .mockResolvedValue({ size: 0, isFile: true, isDirectory: false, mtimeMs: 0 })
    const deleteFileSpy = vi.fn().mockResolvedValue(undefined)
    stubWindowRole('primary')
    window.api = {
      ...window.api,
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test spy verifies real statRuntimePath -> deleteFile path does not delete transferred untitled files.
      fs: { ...window.api?.fs, stat: statSpy, deleteFile: deleteFileSpy } as Window['api']['fs']
    }

    const auxClient = loopback.cluster.addPeer({
      windowId: 'win_aux',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })
    auxClient.registerWindowRpcHandlers(EDITOR_TAB_TRANSFER_RPC_NAMESPACE, {
      [EDITOR_TAB_TRANSFER_RECEIVE_METHOD]: () => ({ ok: true, fileId: '/repo/untitled.md' })
    })

    seedRepoAndWorktree()
    // Omit deleteUntouchedOnClose (undefined): shouldDeleteUntouchedUntitledFile checks `!== false`.
    const fileId = useAppStore.getState().openFile(
      {
        filePath: '/repo/untitled.md',
        relativePath: 'untitled.md',
        worktreeId: 'wt-1',
        language: 'markdown',
        mode: 'edit',
        isUntitled: true
      },
      { preview: false, selection: 'focus' }
    )
    const tab = useAppStore
      .getState()
      .unifiedTabsByWorktree['wt-1']?.find((candidate) => candidate.entityId === fileId)

    const moved = await moveEditorTabToOtherWindow({
      fileId,
      unifiedTabId: tab!.id,
      client: loopback.primaryClient
    })
    await Promise.resolve()

    expect(moved).toBe(true)
    expect(useAppStore.getState().openFiles).toHaveLength(0)
    expect(useAppStore.getState().recentlyClosedEditorTabsByWorktree['wt-1'] ?? []).toHaveLength(0)
    expect(statSpy).not.toHaveBeenCalled()
    expect(deleteFileSpy).not.toHaveBeenCalled()
  })

  it('refuses conflicting dirty drafts across folder+worktree shared buffers and on target frame flush failure', async () => {
    stubWindowRole('primary')
    const folderId = 'f1'
    const folderKey = folderWorkspaceKey(folderId)
    seedRepoAndWorktree('wt-1', '/repo', {
      folderWorkspaces: [
        makeFolderWorkspace({
          id: folderId,
          projectGroupId: 'pg-1',
          name: 'RepoFolder',
          folderPath: '/repo',
          executionHostId: 'local'
        })
      ],
      projectGroups: [
        {
          id: 'pg-1',
          name: 'Local',
          parentPath: null,
          executionHostId: 'local',
          parentGroupId: null,
          createdFrom: 'manual',
          tabOrder: 0,
          isCollapsed: false,
          color: null,
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })

    const folderFileId = useAppStore.getState().openFile({
      filePath: '/repo/notes.md',
      relativePath: 'notes.md',
      worktreeId: folderKey,
      language: 'markdown',
      mode: 'edit'
    })
    useAppStore.getState().setEditorDraft(folderFileId, 'folder draft B')
    useAppStore.getState().markFileDirty(folderFileId, true)

    // Incoming move from repo worktree wt-1 for the same physical file must detect folder:f1's dirty buffer.
    const crossWorkspaceConflict = await handleReceiveMovedEditorTab({
      file: {
        filePath: '/repo/notes.md',
        relativePath: 'notes.md',
        worktreeId: 'wt-1',
        language: 'markdown',
        mode: 'edit'
      },
      placementWorkspaceId: 'wt-1',
      dirtyDraftContent: 'worktree draft A'
    } satisfies MovedEditorTabPayload)
    expect(crossWorkspaceConflict.ok).toBe(false)
    if (!crossWorkspaceConflict.ok) {
      expect(crossWorkspaceConflict.reason).toBe('conflicting_dirty_draft')
    }
    expect(useAppStore.getState().editorDrafts[folderFileId]).toBe('folder draft B')

    // Target frame flush failure must refuse instead of ignoring the boolean return.
    const unregisterFlush = registerEditorFrameFlush(folderFileId, async () => false)
    try {
      const flushFailure = await handleReceiveMovedEditorTab({
        file: {
          filePath: '/repo/notes.md',
          relativePath: 'notes.md',
          worktreeId: 'wt-1',
          language: 'markdown',
          mode: 'edit'
        },
        placementWorkspaceId: 'wt-1',
        dirtyDraftContent: 'folder draft B'
      } satisfies MovedEditorTabPayload)
      expect(flushFailure.ok).toBe(false)
      if (!flushFailure.ok) {
        expect(flushFailure.reason).toBe('flush_failed')
      }
    } finally {
      unregisterFlush()
    }
  })

  it('refuses moves when source has unsaved bytes-editor edits and preserves dirty unstaged diffs without clobbering staged diffs', async () => {
    stubWindowRole('primary')
    seedRepoAndWorktree()

    // Bytes-editor dirty guard: must refuse move without closing source.
    const bytesFileId = useAppStore.getState().openFile({
      filePath: '/repo/diagram.drawio',
      relativePath: 'diagram.drawio',
      worktreeId: 'wt-1',
      language: 'xml',
      mode: 'edit'
    })
    const bytesTab = useAppStore.getState().unifiedTabsByWorktree['wt-1']?.[0]
    const viewToken = Symbol('bytes-view')
    holdEditorBytesEdits(bytesFileId, viewToken)
    try {
      const movedBytes = await moveEditorTabToOtherWindow({
        fileId: bytesFileId,
        unifiedTabId: bytesTab!.id
      })
      expect(movedBytes).toBe(false)
      expect(useAppStore.getState().openFiles.some((f) => f.id === bytesFileId)).toBe(true)
    } finally {
      releaseEditorBytesEdits(bytesFileId, viewToken)
    }

    // Staged vs unstaged diff coexistence + dirty unstaged draft + externalMutation banner restoration.
    useAppStore.getState().openDiff('wt-1', '/repo/app.ts', 'app.ts', 'typescript', true)
    const stagedFile = useAppStore
      .getState()
      .openFiles.find((f) => f.mode === 'diff' && f.diffSource === 'staged')
    expect(stagedFile).toBeDefined()

    const receivedDiff = await handleReceiveMovedEditorTab({
      file: {
        filePath: '/repo/app.ts',
        relativePath: 'app.ts',
        worktreeId: 'wt-1',
        language: 'typescript',
        mode: 'diff',
        diffSource: 'unstaged',
        lastKnownDiskSignature: 'sig-diff-1',
        externalMutation: 'changed'
      },
      placementWorkspaceId: 'wt-1',
      dirtyDraftContent: 'edited unstaged diff content'
    } satisfies MovedEditorTabPayload)
    expect(receivedDiff.ok).toBe(true)
    if (!receivedDiff.ok) {
      return
    }
    const postState = useAppStore.getState()
    const stillStaged = postState.openFiles.find((f) => f.id === stagedFile!.id)
    const openedUnstaged = postState.openFiles.find((f) => f.id === receivedDiff.fileId)
    expect(stillStaged?.diffSource).toBe('staged')
    expect(openedUnstaged?.diffSource).toBe('unstaged')
    expect(openedUnstaged?.id).not.toBe(stagedFile!.id)
    expect(openedUnstaged?.isDirty).toBe(true)
    expect(openedUnstaged?.externalMutation).toBe('changed')
    expect(postState.editorDrafts[receivedDiff.fileId]).toBe('edited unstaged diff content')
  })

  it('rejects unknown workspaces, blocks auxiliary receive while persistence gate is locked, and pins Follow-mode auxiliary when primary empties', async () => {
    stubWindowRole('auxiliary-workbench')
    seedRepoAndWorktree('wt-1', '/repo')
    expect(isKnownPrimaryWorkspace(useAppStore.getState(), 'does-not-exist')).toBe(false)

    // Locked auxiliary persistence gate (redock / unload staging) must reject incoming moves.
    lockAuxiliaryDeckPersistence('right-sidebar')
    const blocked = await handleReceiveMovedEditorTab({
      file: {
        filePath: '/repo/a.ts',
        relativePath: 'a.ts',
        worktreeId: 'wt-1',
        language: 'typescript',
        mode: 'edit'
      },
      placementWorkspaceId: 'wt-1'
    } satisfies MovedEditorTabPayload)
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.reason).toBe('target_unavailable')
    }

    unlockAuxiliaryDeckPersistence('right-sidebar', {
      deckOpenFilesByWorkspace: {},
      deckActiveFileByWorkspace: {},
      deckTabsByWorkspace: {},
      deckGroupsByWorkspace: {},
      deckLayoutsByWorkspace: {},
      deckActiveGroupByWorkspace: {}
    })

    // Unknown worktree must be rejected (fixes undefined !== null bug).
    const unknown = await handleReceiveMovedEditorTab({
      file: {
        filePath: '/ghost/a.ts',
        relativePath: 'a.ts',
        worktreeId: 'ghost-wt',
        language: 'typescript',
        mode: 'edit'
      },
      placementWorkspaceId: 'ghost-wt'
    } satisfies MovedEditorTabPayload)
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.reason).toBe('workspace_unavailable')
    }

    // Follow-mode auxiliary receiving primary's LAST tab must pin to wt-1 so primary's null broadcast never collapses the deck.
    seedAuxiliaryWorkspaceContextAtStartup('right-sidebar', { mode: 'follow' }, 'wt-1', 'local')
    const lastTabReceived = await handleReceiveMovedEditorTab({
      file: {
        filePath: '/repo/last.ts',
        relativePath: 'last.ts',
        worktreeId: 'wt-1',
        language: 'typescript',
        mode: 'edit'
      },
      placementWorkspaceId: 'wt-1',
      placementExecutionHostId: 'local',
      willDeactivatePrimaryWorkspace: true
    } satisfies MovedEditorTabPayload)
    expect(lastTabReceived.ok).toBe(true)
    expect(useAuxiliaryWorkspaceContextStore.getState().context.binding.mode).toBe('pin')
    expect(useAppStore.getState().activeWorktreeId).toBe('wt-1')

    // Markdown preview frontmatter/TOC state must bind under markdownPreviewSourceFileId.
    const mdEditId = useAppStore.getState().openFile({
      filePath: '/repo/doc.md',
      relativePath: 'doc.md',
      worktreeId: 'wt-1',
      language: 'markdown',
      mode: 'edit'
    })
    const mdPreviewRes = await handleReceiveMovedEditorTab({
      file: {
        filePath: '/repo/doc.md',
        relativePath: 'doc.md',
        worktreeId: 'wt-1',
        language: 'markdown',
        mode: 'markdown-preview',
        markdownPreviewSourceFileId: 'source-window-different-id'
      },
      placementWorkspaceId: 'wt-1',
      viewState: {
        markdownFrontmatterVisible: false,
        markdownTableOfContentsVisible: true
      }
    } satisfies MovedEditorTabPayload)
    expect(mdPreviewRes.ok).toBe(true)
    if (mdPreviewRes.ok) {
      const preview = useAppStore.getState().openFiles.find((f) => f.id === mdPreviewRes.fileId)
      expect(preview?.markdownPreviewSourceFileId).toBe(mdEditId)
      expect(useAppStore.getState().markdownFrontmatterVisible[mdEditId]).toBe(false)
      expect(useAppStore.getState().markdownTableOfContentsVisible[mdEditId]).toBe(true)
    }
  })

  it('preserves sibling split copies on clean move, closes all dirty copies across workspaces, guards concurrent opposite moves and mid-RPC edits, and publishes auxiliary dirty leases', async () => {
    const loopback = installLoopbackWindowBusForTests()
    restoreLoopback = loopback.restore
    stubWindowRole('primary')
    const wt2 = makeWorktree('wt-2', 'wt-2', { repoId: 'repo-1', path: '/repo-2' })
    seedRepoAndWorktree('wt-1', '/repo', {
      worktreesByRepo: {
        'repo-1': [makeWorktree('wt-1', 'wt-1', { repoId: 'repo-1', path: '/repo' }), wt2]
      }
    })

    const auxClient = loopback.cluster.addPeer({
      windowId: 'win_aux',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })
    let onRpcReceive: ((raw: unknown) => unknown) | null = null
    let allowSyncDraft = false
    auxClient.registerWindowRpcHandlers(EDITOR_TAB_TRANSFER_RPC_NAMESPACE, {
      [EDITOR_TAB_TRANSFER_RECEIVE_METHOD]: (raw: unknown) =>
        onRpcReceive ? onRpcReceive(raw) : { ok: true, fileId: '/repo/split.ts' },
      [EDITOR_TAB_TRANSFER_SYNC_DRAFT_METHOD]: () => ({ ok: allowSyncDraft })
    })

    // 1. Clean split copy: only the clicked unifiedTabId closes; sibling split group survives.
    const splitFileId = useAppStore.getState().openFile({
      filePath: '/repo/split.ts',
      relativePath: 'split.ts',
      worktreeId: 'wt-1',
      language: 'typescript',
      mode: 'edit'
    })
    const firstTab = useAppStore.getState().unifiedTabsByWorktree['wt-1']![0]
    const group2 = useAppStore
      .getState()
      .createEmptySplitGroup('wt-1', firstTab.groupId, 'right', { activate: false })
    const secondTab = useAppStore.getState().createUnifiedTab('wt-1', 'editor', {
      entityId: splitFileId,
      label: 'split.ts',
      targetGroupId: group2!
    })
    const movedSplit = await moveEditorTabToOtherWindow({
      fileId: splitFileId,
      unifiedTabId: firstTab.id,
      client: loopback.primaryClient
    })
    expect(movedSplit).toBe(true)
    const remainingTabs = useAppStore.getState().unifiedTabsByWorktree['wt-1'] ?? []
    expect(remainingTabs.map((t) => t.id)).toEqual([secondTab.id])
    expect(useAppStore.getState().openFiles.some((f) => f.id === splitFileId)).toBe(true)
    expect(useAppStore.getState().recentlyClosedEditorTabsByWorktree['wt-1'] ?? []).toHaveLength(0)

    // 2. Simultaneous opposite-direction move + mid-RPC edit protection.
    const raceFileId = useAppStore.getState().openFile({
      filePath: '/repo/race.ts',
      relativePath: 'race.ts',
      worktreeId: 'wt-1',
      language: 'typescript',
      mode: 'edit'
    })
    useAppStore.getState().setEditorDraft(raceFileId, 'draft v1')
    useAppStore.getState().markFileDirty(raceFileId, true)
    const raceTab = useAppStore
      .getState()
      .unifiedTabsByWorktree['wt-1']!.find((t) => t.entityId === raceFileId)!

    let oppositeDirectionResult: Awaited<ReturnType<typeof handleReceiveMovedEditorTab>> | null =
      null
    allowSyncDraft = false
    onRpcReceive = async () => {
      // Simulate an incoming opposite-direction transfer arriving while outgoing RPC is in flight.
      oppositeDirectionResult = await handleReceiveMovedEditorTab({
        file: {
          filePath: '/repo/race.ts',
          relativePath: 'race.ts',
          worktreeId: 'wt-1',
          language: 'typescript',
          mode: 'edit'
        },
        placementWorkspaceId: 'wt-1',
        dirtyDraftContent: 'incoming opposite draft'
      } satisfies MovedEditorTabPayload)
      // Simulate user typing during RPC round-trip.
      useAppStore.getState().setEditorDraft(raceFileId, 'draft v2 typed during rpc')
      return { ok: true, fileId: raceFileId }
    }
    const movedRace = await moveEditorTabToOtherWindow({
      fileId: raceFileId,
      unifiedTabId: raceTab.id,
      client: loopback.primaryClient
    })
    expect(oppositeDirectionResult).toMatchObject({ ok: false, reason: 'transfer_in_progress' })
    expect(movedRace).toBe(false)
    expect(useAppStore.getState().editorDrafts[raceFileId]).toBe('draft v2 typed during rpc')

    // 3. Dirty cross-workspace copies ALL close without leaving a second live dirty copy in source.
    onRpcReceive = () => ({ ok: true, fileId: raceFileId })
    useAppStore.getState().openFile(
      {
        filePath: '/repo/race.ts',
        relativePath: 'race.ts',
        worktreeId: 'wt-1',
        language: 'typescript',
        mode: 'edit'
      },
      { placementWorkspaceId: 'wt-2', selection: 'background' }
    )
    expect(
      useAppStore.getState().unifiedTabsByWorktree['wt-2']?.some((t) => t.entityId === raceFileId)
    ).toBe(true)
    const movedDirtyAll = await moveEditorTabToOtherWindow({
      fileId: raceFileId,
      unifiedTabId: raceTab.id,
      client: loopback.primaryClient
    })
    expect(movedDirtyAll).toBe(true)
    expect(useAppStore.getState().openFiles.some((f) => f.id === raceFileId)).toBe(false)
    expect(
      useAppStore.getState().unifiedTabsByWorktree['wt-1']?.some((t) => t.entityId === raceFileId)
    ).toBe(false)
    expect(
      useAppStore.getState().unifiedTabsByWorktree['wt-2']?.some((t) => t.entityId === raceFileId)
    ).toBe(false)
    expect(useAppStore.getState().recentlyClosedEditorTabsByWorktree['wt-1'] ?? []).toHaveLength(0)

    // 4. Auxiliary dirty-buffer lease publisher works even with canDetachWindows=false.
    stubWindowRole('auxiliary-workbench')
    const emittedTopics: string[] = []
    const origEmit = loopback.primaryClient.emitWindowEvent.bind(loopback.primaryClient)
    loopback.primaryClient.emitWindowEvent = (target, topic, payload) => {
      emittedTopics.push(topic)
      origEmit(target, topic, payload)
    }
    const stopPublisher = startWorkbenchDirtyBufferLeasePublisher()
    try {
      const auxFileId = useAppStore.getState().openFile({
        filePath: '/repo/aux-dirty.ts',
        relativePath: 'aux-dirty.ts',
        worktreeId: 'wt-1',
        language: 'typescript',
        mode: 'edit'
      })
      useAppStore.getState().setEditorDraft(auxFileId, 'dirty in auxiliary')
      useAppStore.getState().markFileDirty(auxFileId, true)
      expect(emittedTopics).toContain('dirtyBufferLease.acquire')
    } finally {
      stopPublisher()
    }

    // 5. Cross-workspace edit tab & dirty unstaged diff survive encodeAuxiliaryEditorDeckRecord.
    const encoded = encodeAuxiliaryEditorDeckRecord({
      openFiles: [
        {
          id: '/repo/child.ts',
          filePath: '/repo/child.ts',
          relativePath: 'child.ts',
          worktreeId: 'wt-1',
          language: 'typescript',
          mode: 'edit',
          isDirty: false
        },
        {
          id: 'wt-1::diff::unstaged::edited.ts',
          filePath: '/repo/edited.ts',
          relativePath: 'edited.ts',
          worktreeId: 'wt-1',
          language: 'typescript',
          mode: 'diff',
          diffSource: 'unstaged',
          isDirty: true,
          lastKnownDiskSignature: 'sig-u1'
        }
      ],
      editorDrafts: { 'wt-1::diff::unstaged::edited.ts': 'unsaved diff edit' },
      unifiedTabsByWorktree: {
        'folder:f1': [
          {
            id: 'tab-cross',
            entityId: '/repo/child.ts',
            groupId: 'g-1',
            worktreeId: 'folder:f1',
            contentType: 'editor',
            label: 'child.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 1
          }
        ]
      },
      groupsByWorktree: {
        'folder:f1': [
          { id: 'g-1', worktreeId: 'folder:f1', activeTabId: 'tab-cross', tabOrder: ['tab-cross'] }
        ]
      },
      activeFileIdByWorktree: { 'folder:f1': '/repo/child.ts' }
    })
    expect(encoded.deckTabsByWorkspace['folder:f1']).toHaveLength(1)
    expect(encoded.deckActiveFileByWorkspace['folder:f1']).toBe('/repo/child.ts')
    expect(
      encoded.deckOpenFilesByWorkspace['wt-1']?.find((f) => f.filePath === '/repo/edited.ts')
        ?.dirtyDraftContent
    ).toBe('unsaved diff edit')
  })
})
