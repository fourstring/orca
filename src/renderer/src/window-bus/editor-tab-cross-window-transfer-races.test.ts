// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { unlockAuxiliaryDeckPersistence } from '@/app-shell/multi-window/auxiliary-deck-persistence-gate'
import { registerPendingEditorFlush } from '@/components/editor/save/flush/editor-pending-flush'
import {
  makeFolderWorkspace,
  makeRepo,
  makeWorktree
} from '@/components/worktree-jump/worktree-jump-palette-test-fixtures'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import { useAppStore } from '@/store/index'
import { buildOwnedEditorFileId } from '@/store/slices/editor/file-ids/editor-file-ids'
import { encodeAuxiliaryEditorDeckRecord } from '../../../shared/multi-window/auxiliary-editor-deck-types'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { adoptAuxiliaryDeckIntoPrimaryStore } from './adopt-detached-editor-tabs'
import {
  EDITOR_TAB_TRANSFER_RECEIVE_METHOD,
  EDITOR_TAB_TRANSFER_RPC_NAMESPACE,
  handleReceiveMovedEditorTab,
  moveEditorTabToOtherWindow,
  parseMovedEditorTabPayload,
  type MovedEditorTabPayload
} from './editor-tab-cross-window-transfer'
import {
  buildEditorTabTransferLockKey,
  markPrimaryRedockAdoptionInFlight
} from './editor-tab-transfer-locks'
import { handleSyncMovedEditorDraft } from './receive-moved-editor-tab'
import { installLoopbackWindowBusForTests } from './window-bus-client'
import { useAuxiliaryWorkspaceContextStore } from './workspace-context-sync'

describe('editor-tab-cross-window-transfer race and isolation invariants', () => {
  const originalWindowsApi = window.api?.windows
  const originalGhApi = window.api?.gh
  let restoreLoopback: (() => void) | null = null

  const stubWindowRole = (role: 'primary' | 'auxiliary-workbench') => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub mirrors multi-window-bridge.ts.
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
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub supplies gh namespace for setActiveWorktree.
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
      activeRepoId: null,
      activeWorktreeId: null,
      activeWorkspaceExecutionHostId: null,
      openFiles: [],
      activeFileId: null,
      activeFileIdByWorktree: {},
      editorDrafts: {},
      strandedEditorDrafts: {},
      unifiedTabsByWorktree: {},
      groupsByWorktree: {},
      layoutByWorktree: {},
      activeGroupIdByWorktree: {},
      tabsByWorktree: {},
      browserTabsByWorktree: {},
      activeTabType: 'terminal',
      activeView: 'terminal'
    })
    window.api = { ...window.api, windows: originalWindowsApi, gh: originalGhApi }
    vi.restoreAllMocks()
  })

  it('guards Primary redock race, dirty unstaged diff promotion, SSH/client-local host routing, redock conflicts, WSL locks, and TipTap sync', async () => {
    const loopback = installLoopbackWindowBusForTests()
    restoreLoopback = loopback.restore
    stubWindowRole('primary')

    // 1. Primary -> Auxiliary redock race: if redock runs before Primary closes source, source stays intact.
    seedRepoAndWorktree('wt-1', '/repo')
    const auxClient = loopback.cluster.addPeer({
      windowId: 'win_aux',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })
    auxClient.registerWindowRpcHandlers(EDITOR_TAB_TRANSFER_RPC_NAMESPACE, {
      [EDITOR_TAB_TRANSFER_RECEIVE_METHOD]: () => {
        markPrimaryRedockAdoptionInFlight('right-sidebar', true)
        markPrimaryRedockAdoptionInFlight('right-sidebar', false)
        return { ok: true, fileId: '/repo/redock-race.ts' }
      }
    })
    const redockFileId = useAppStore.getState().openFile({
      filePath: '/repo/redock-race.ts',
      relativePath: 'redock-race.ts',
      worktreeId: 'wt-1',
      language: 'typescript',
      mode: 'edit'
    })
    useAppStore.getState().setEditorDraft(redockFileId, 'must survive redock race')
    useAppStore.getState().markFileDirty(redockFileId, true)
    const redockTab = useAppStore.getState().unifiedTabsByWorktree['wt-1']![0]
    expect(
      await moveEditorTabToOtherWindow({
        fileId: redockFileId,
        unifiedTabId: redockTab.id,
        client: loopback.primaryClient
      })
    ).toBe(true)
    expect(useAppStore.getState().openFiles.some((f) => f.id === redockFileId)).toBe(true)
    expect(useAppStore.getState().editorDrafts[redockFileId]).toBe('must survive redock race')

    // 2. Dirty unstaged diff upgrades clean edit AND promotes diff-only tab to an editor tab on deck encode.
    const encodedBoth = encodeAuxiliaryEditorDeckRecord({
      openFiles: [
        {
          id: '/repo/clean-edit.ts',
          filePath: '/repo/clean-edit.ts',
          relativePath: 'clean-edit.ts',
          worktreeId: 'wt-1',
          language: 'typescript',
          mode: 'edit',
          isDirty: false
        },
        {
          id: 'wt-1::diff::unstaged::clean-edit.ts',
          filePath: '/repo/clean-edit.ts',
          relativePath: 'clean-edit.ts',
          worktreeId: 'wt-1',
          language: 'typescript',
          mode: 'diff',
          diffSource: 'unstaged',
          isDirty: true,
          lastKnownDiskSignature: 'sig-diff-upgrade'
        },
        {
          id: 'wt-1::diff::unstaged::diff-only.ts',
          filePath: '/repo/diff-only.ts',
          relativePath: 'diff-only.ts',
          worktreeId: 'wt-1',
          language: 'typescript',
          mode: 'diff',
          diffSource: 'unstaged',
          isDirty: true
        }
      ],
      editorDrafts: {
        'wt-1::diff::unstaged::clean-edit.ts': 'diff draft wins over clean edit',
        'wt-1::diff::unstaged::diff-only.ts': 'diff-only unsaved edits'
      },
      unifiedTabsByWorktree: {
        'wt-1': [
          {
            id: 'tab-diff-only',
            entityId: 'wt-1::diff::unstaged::diff-only.ts',
            groupId: 'g-diff',
            worktreeId: 'wt-1',
            contentType: 'diff',
            label: 'diff-only.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 1
          }
        ]
      },
      groupsByWorktree: {
        'wt-1': [
          {
            id: 'g-diff',
            worktreeId: 'wt-1',
            activeTabId: 'tab-diff-only',
            tabOrder: ['tab-diff-only']
          }
        ]
      },
      activeFileIdByWorktree: { 'wt-1': 'wt-1::diff::unstaged::diff-only.ts' }
    })
    expect(
      encodedBoth.deckOpenFilesByWorkspace['wt-1']?.find(
        (f) => f.filePath === '/repo/clean-edit.ts'
      )?.dirtyDraftContent
    ).toBe('diff draft wins over clean edit')
    expect(encodedBoth.deckTabsByWorkspace['wt-1']).toEqual([
      expect.objectContaining({
        id: 'tab-diff-only',
        contentType: 'editor',
        entityId: '/repo/diff-only.ts'
      })
    ])
    expect(encodedBoth.deckActiveFileByWorkspace['wt-1']).toBe('/repo/diff-only.ts')

    // 3. Client-local read-only tab in SSH workspace & external SSH file in local workspace preserve separate workspace vs file hosts.
    const sshRepo = { ...makeRepo(), id: 'repo-ssh', path: '/srv/app', connectionId: 'prod-box' }
    const sshWt = makeWorktree('wt-ssh', 'wt-ssh', {
      repoId: 'repo-ssh',
      path: '/srv/app',
      hostId: 'ssh:prod-box'
    })
    const localRepo = { ...makeRepo(), id: 'repo-local', path: '/local' }
    const localWt = makeWorktree('wt-local', 'wt-local', {
      repoId: 'repo-local',
      path: '/local',
      hostId: 'local'
    })
    useAppStore.setState({
      repos: [sshRepo, localRepo],
      worktreesByRepo: { 'repo-ssh': [sshWt], 'repo-local': [localWt] },
      activeRepoId: 'repo-ssh',
      activeWorktreeId: 'wt-ssh',
      activeWorkspaceExecutionHostId: 'ssh:prod-box',
      openFiles: [],
      editorDrafts: {},
      unifiedTabsByWorktree: {},
      groupsByWorktree: {},
      layoutByWorktree: {},
      workspaceSessionReady: true
    })
    const capturedPayloads: MovedEditorTabPayload[] = []
    auxClient.registerWindowRpcHandlers(EDITOR_TAB_TRANSFER_RPC_NAMESPACE, {
      [EDITOR_TAB_TRANSFER_RECEIVE_METHOD]: (raw: unknown) => {
        const parsed = parseMovedEditorTabPayload(raw)
        if (!parsed) {
          return { ok: false, reason: 'invalid_payload' }
        }
        capturedPayloads.push(parsed)
        return { ok: true, fileId: parsed.file.filePath }
      }
    })
    const logId = useAppStore.getState().openFile({
      filePath: '/tmp/local-agent.log',
      relativePath: '/tmp/local-agent.log',
      worktreeId: 'wt-ssh',
      language: 'plaintext',
      mode: 'edit',
      readOnly: true,
      liveTail: true,
      runtimeEnvironmentId: null
    })
    const logTab = useAppStore.getState().unifiedTabsByWorktree['wt-ssh']![0]
    expect(
      await moveEditorTabToOtherWindow({
        fileId: logId,
        unifiedTabId: logTab.id,
        client: loopback.primaryClient
      })
    ).toBe(true)
    const logPayload = capturedPayloads.at(-1)!
    expect(logPayload.placementExecutionHostId).toBe('ssh:prod-box')
    expect(logPayload.fileExecutionHostId).toBe('local')

    useAppStore.setState({
      activeRepoId: 'repo-local',
      activeWorktreeId: 'wt-local',
      activeWorkspaceExecutionHostId: 'local'
    })
    const extSshId = useAppStore.getState().openFile({
      filePath: '/etc/nginx.conf',
      relativePath: '/etc/nginx.conf',
      worktreeId: 'wt-local',
      language: 'plaintext',
      mode: 'edit',
      externalSshTargetId: 'prod-box',
      runtimeEnvironmentId: null
    })
    const extTab = useAppStore.getState().unifiedTabsByWorktree['wt-local']![0]
    expect(
      await moveEditorTabToOtherWindow({
        fileId: extSshId,
        unifiedTabId: extTab.id,
        client: loopback.primaryClient
      })
    ).toBe(true)
    const extPayload = capturedPayloads.at(-1)!
    expect(extPayload.placementExecutionHostId).toBe('local')
    expect(extPayload.fileExecutionHostId).toBe('ssh:prod-box')

    // Verify receiver accepts both payloads cleanly without stamping cross-host provenance.
    unlockAuxiliaryDeckPersistence('right-sidebar', {
      deckOpenFilesByWorkspace: {},
      deckActiveFileByWorkspace: {},
      deckTabsByWorkspace: {},
      deckGroupsByWorkspace: {},
      deckLayoutsByWorkspace: {},
      deckActiveGroupByWorkspace: {}
    })
    stubWindowRole('auxiliary-workbench')
    useAppStore.setState({ openFiles: [], unifiedTabsByWorktree: {}, groupsByWorktree: {} })
    const logReceive = await handleReceiveMovedEditorTab(logPayload)
    expect(logReceive).toEqual(expect.objectContaining({ ok: true }))
    const receivedLog = useAppStore
      .getState()
      .openFiles.find((f) => f.filePath === '/tmp/local-agent.log')
    expect(receivedLog?.operationProvenance).toBeUndefined()
    expect(receivedLog ? getOpenFileExecutionHostId(receivedLog) : undefined).toBe('local')

    const extReceive = await handleReceiveMovedEditorTab(extPayload)
    expect(extReceive).toEqual(expect.objectContaining({ ok: true }))
    const receivedExt = useAppStore
      .getState()
      .openFiles.find((f) => f.filePath === '/etc/nginx.conf')
    expect(receivedExt?.externalSshTargetId).toBe('prod-box')
    expect(receivedExt?.operationProvenance?.generation.route.executionHostId).toBe('ssh:prod-box')
    expect(receivedExt?.operationProvenance?.generation.route.runtimeEnvironmentId).toBeNull()

    // 4. Redock adoption preserves Primary's dirty folder-workspace buffer instead of overwriting via shared record.
    stubWindowRole('primary')
    const folderKey = folderWorkspaceKey('f-redock')
    seedRepoAndWorktree('wt-1', '/repo', {
      openFiles: [],
      editorDrafts: {},
      strandedEditorDrafts: {},
      unifiedTabsByWorktree: {},
      groupsByWorktree: {},
      layoutByWorktree: {},
      folderWorkspaces: [
        makeFolderWorkspace({
          id: 'f-redock',
          projectGroupId: 'pg-1',
          name: 'RedockFolder',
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
    const primaryFolderFileId = useAppStore.getState().openFile({
      filePath: '/repo/shared.md',
      relativePath: 'shared.md',
      worktreeId: folderKey,
      language: 'markdown',
      mode: 'edit'
    })
    useAppStore.getState().setEditorDraft(primaryFolderFileId, 'primary folder edits')
    useAppStore.getState().markFileDirty(primaryFolderFileId, true)
    await adoptAuxiliaryDeckIntoPrimaryStore(
      {
        deckOpenFilesByWorkspace: {
          'wt-1': [
            {
              filePath: '/repo/shared.md',
              relativePath: 'shared.md',
              worktreeId: 'wt-1',
              language: 'markdown',
              dirtyDraftContent: 'aux worktree edits'
            }
          ]
        },
        deckActiveFileByWorkspace: {},
        deckTabsByWorkspace: {},
        deckGroupsByWorkspace: {},
        deckLayoutsByWorkspace: {},
        deckActiveGroupByWorkspace: {}
      },
      'redock'
    )
    expect(useAppStore.getState().editorDrafts[primaryFolderFileId]).toBe('primary folder edits')
    expect(useAppStore.getState().strandedEditorDrafts['wt-1']?.[0]?.dirtyDraftContent).toBe(
      'aux worktree edits'
    )

    // 5. WSL UNC aliases normalize to one lock key; TipTap-style flush without hasChange blocks overwrite.
    const wslState = useAppStore.getState()
    expect(
      buildEditorTabTransferLockKey({
        state: wslState,
        file: {
          worktreeId: 'wt-1',
          filePath: '\\\\wsl$\\Ubuntu\\repo\\a.ts',
          runtimeEnvironmentId: null
        },
        hostIdOverride: 'local'
      })
    ).toBe(
      buildEditorTabTransferLockKey({
        state: wslState,
        file: {
          worktreeId: 'wt-1',
          filePath: '\\\\wsl.localhost\\Ubuntu\\repo\\a.ts',
          runtimeEnvironmentId: null
        },
        hostIdOverride: 'local'
      })
    )
    const tiptapId = useAppStore.getState().openFile({
      filePath: '/repo/tiptap.md',
      relativePath: 'tiptap.md',
      worktreeId: 'wt-1',
      language: 'markdown',
      mode: 'edit'
    })
    useAppStore.getState().setEditorDraft(tiptapId, 'v1')
    useAppStore.getState().markFileDirty(tiptapId, true)
    const unregisterTipTap = registerPendingEditorFlush(tiptapId, () => {
      useAppStore.getState().setEditorDraft(tiptapId, 'v1 + live target tiptap typing')
    })
    try {
      const syncOutcome = await handleSyncMovedEditorDraft({
        fileId: tiptapId,
        expectedDraft: 'v1',
        nextDraft: 'v2 from source'
      })
      expect(syncOutcome.ok).toBe(false)
      expect(useAppStore.getState().editorDrafts[tiptapId]).toBe('v1 + live target tiptap typing')
    } finally {
      unregisterTipTap()
    }
  })

  it('isolates same-path multi-owner placements on redock and allows cross-workspace client-local read-only tabs', async () => {
    stubWindowRole('primary')
    const folderKey = folderWorkspaceKey('f-iso')
    const rtWt = makeWorktree('wt-rt', 'wt-rt', {
      repoId: 'repo-rt',
      path: '/repo',
      runtimeOwnerEnvironmentId: 'env-1'
    })
    const rtRepo = {
      ...makeRepo(),
      id: 'repo-rt',
      path: '/repo',
      runtimeOwnerEnvironmentId: 'env-1'
    }
    const sshRepo = { ...makeRepo(), id: 'repo-ssh', path: '/srv/app', connectionId: 'prod-box' }
    const sshWt = makeWorktree('wt-ssh', 'wt-ssh', {
      repoId: 'repo-ssh',
      path: '/srv/app',
      hostId: 'ssh:prod-box'
    })
    seedRepoAndWorktree('wt-1', '/repo', {
      repos: [{ ...makeRepo(), id: 'repo-1', path: '/repo' }, rtRepo, sshRepo],
      worktreesByRepo: {
        'repo-1': [makeWorktree('wt-1', 'wt-1', { repoId: 'repo-1', path: '/repo' })],
        'repo-rt': [rtWt],
        'repo-ssh': [sshWt]
      },
      folderWorkspaces: [
        makeFolderWorkspace({
          id: 'f-iso',
          projectGroupId: 'pg-1',
          name: 'IsoFolder',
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

    // 1. Folder + local worktree + runtime worktree sharing /repo/README.md never bleed placements across owners (even when folder/runtime iterate first).
    const folderOwnedId = buildOwnedEditorFileId('/repo/README.md', folderKey, undefined)
    await adoptAuxiliaryDeckIntoPrimaryStore(
      {
        deckOpenFilesByWorkspace: {
          [folderKey]: [
            {
              filePath: '/repo/README.md',
              relativePath: 'README.md',
              worktreeId: folderKey,
              language: 'markdown'
            }
          ],
          'wt-rt': [
            {
              filePath: '/repo/README.md',
              relativePath: 'README.md',
              worktreeId: 'wt-rt',
              language: 'markdown',
              runtimeEnvironmentId: 'env-1'
            }
          ],
          'wt-1': [
            {
              filePath: '/repo/README.md',
              relativePath: 'README.md',
              worktreeId: 'wt-1',
              language: 'markdown'
            }
          ]
        },
        deckActiveFileByWorkspace: {},
        deckTabsByWorkspace: {
          'wt-1': [
            {
              id: 'tab-wt1',
              entityId: '/repo/README.md',
              groupId: 'g-wt1',
              worktreeId: 'wt-1',
              contentType: 'editor',
              label: 'README.md',
              customLabel: null,
              color: null,
              sortOrder: 0,
              createdAt: 1
            }
          ],
          [folderKey]: [
            {
              id: 'tab-folder',
              entityId: folderOwnedId,
              groupId: 'g-folder',
              worktreeId: folderKey,
              contentType: 'editor',
              label: 'README.md',
              customLabel: null,
              color: null,
              sortOrder: 0,
              createdAt: 1
            }
          ]
        },
        deckGroupsByWorkspace: {},
        deckLayoutsByWorkspace: {},
        deckActiveGroupByWorkspace: {}
      },
      'redock'
    )
    const afterRedock = useAppStore.getState()
    expect(afterRedock.unifiedTabsByWorktree['wt-1']).toHaveLength(1)
    expect(afterRedock.unifiedTabsByWorktree[folderKey]).toHaveLength(1)
    expect(afterRedock.unifiedTabsByWorktree['wt-rt']).toHaveLength(1)

    // 2. Cross-workspace client-local read-only log owned by wt-ssh placed in local wt-1 passes contentKnown.
    const crossLogResult = await handleReceiveMovedEditorTab({
      file: {
        filePath: '/tmp/agent.log',
        relativePath: '/tmp/agent.log',
        worktreeId: 'wt-ssh',
        language: 'plaintext',
        mode: 'edit',
        readOnly: true,
        liveTail: true,
        runtimeEnvironmentId: null
      },
      placementWorkspaceId: 'wt-1',
      placementExecutionHostId: 'local',
      fileExecutionHostId: 'local'
    })
    expect(crossLogResult).toEqual(expect.objectContaining({ ok: true }))
  })
})
