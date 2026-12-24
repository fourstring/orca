import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { FolderWorkspace } from '../../../../shared/folder-workspaces/folder-workspace-types'
import type { ProjectGroup } from '../../../../shared/project/groups/project-group-types'
import type { Repo } from '../../../../shared/repository/repo-types'
import type { Tab } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import type { DetectedWorktree } from '../../../../shared/worktree/types'
import { computeEditorActiveViewReadiness } from '@/components/editor/loading/editor-active-view-readiness'
import { normalizeStartupLoadFailureError } from '@/components/editor/loading/editor-panel-file-load-settlement'
import { getOwnerChangedMessage } from '@/lib/editor/file-operations/editor-file-operation-provenance'
import { useAppStore } from '@/store/index'
import {
  WORKTREE_HOST_SELECTOR_NOT_FOUND_CODE,
  WORKTREE_HOST_UNRESOLVED_CODE,
  WORKTREE_HOST_UNRESOLVED_ERROR,
  WORKTREE_OWNER_NOT_READY_ERROR,
  WORKTREE_OWNER_UNREACHABLE_ERROR
} from '@/components/editor/loading/editor-panel-content-types'
import { findFolderWorkspaceOwner } from '@/lib/workspace/ownership/folder-workspace-runtime-owner'
import {
  claimHostCatalogFence,
  withHostCatalogIdentity
} from '@/store/host-catalog/host-catalog-fence'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { findKnownWorktreeById } from '@/store/slices/worktrees/listing/detected-worktree-meta'
import { createTestStore } from '@/store/testing/app-store-test-fixture'
import type { AppState } from '@/store/types'
import { createWindowOpenFileRequestHandler } from './window-open-file-request-handler'
import { tryKickstartWorkspaceDiscovery } from './window-open-file-workspace-discovery'

const ENV_ID = 'env-paired'
const HOST_ID: ExecutionHostId = `runtime:${ENV_ID}`

function createDiscoveryStore(overrides: Partial<AppState>) {
  const listeners = new Set<(state: AppState) => void>()
  let state: AppState = {
    ...createTestStore().getState(),
    activeWorktreeId: null,
    activeWorkspaceExecutionHostId: null,
    activeView: 'terminal',
    workspaceSessionReady: true,
    startupWorktreeRefreshCompleted: false,
    focusGroup: (wt: string, groupId: string) => {
      state = {
        ...state,
        activeGroupIdByWorktree: { ...state.activeGroupIdByWorktree, [wt]: groupId }
      }
      emit()
    },
    activateTab: (tabId: string, opts?: { worktreeId?: string }) => {
      const wt = opts?.worktreeId ?? state.activeWorktreeId
      const tab = wt ? state.unifiedTabsByWorktree[wt]?.find((t) => t.id === tabId) : undefined
      if (!wt || !tab) {
        return
      }
      state = {
        ...state,
        groupsByWorktree: {
          ...state.groupsByWorktree,
          [wt]: state.groupsByWorktree[wt]!.map((g) =>
            g.id === tab.groupId ? { ...g, activeTabId: tabId } : g
          )
        }
      }
      emit()
    },
    ...overrides
  }
  const emit = () => {
    for (const listener of listeners) {
      listener(state)
    }
  }
  return {
    getState: () => state,
    subscribe: (listener: (s: AppState) => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    mutate: (fn: (s: AppState) => AppState) => {
      state = fn(state)
      emit()
    },
    listenerCount: () => listeners.size
  }
}

const makeTab = (id: string, groupId: string, entityId: string, worktreeId: string): Tab => ({
  id,
  groupId,
  entityId,
  worktreeId,
  contentType: 'editor',
  label: 'file.ts',
  customLabel: null,
  color: null,
  sortOrder: 0,
  isPinned: false,
  isPreview: false,
  createdAt: 1
})

const makeFile = (id: string, filePath: string, worktreeId: string): OpenFile => ({
  id,
  worktreeId,
  filePath,
  relativePath: filePath.split('/').at(-1) ?? filePath,
  language: 'typescript',
  isDirty: false,
  mode: 'edit',
  runtimeEnvironmentId: ENV_ID
})

const makeDetected = (id: string, repoId: string, path: string): DetectedWorktree => ({
  id,
  repoId,
  hostId: HOST_ID,
  runtimeOwnerEnvironmentId: ENV_ID,
  displayName: 'folder',
  comment: '',
  linkedIssue: null,
  linkedPR: null,
  linkedLinearIssue: null,
  isArchived: false,
  isUnread: false,
  isPinned: false,
  sortOrder: 0,
  lastActivityAt: 1,
  path,
  head: '',
  branch: '',
  isBare: false,
  isMainWorktree: true,
  ownership: 'orca-managed',
  selectedCheckout: true,
  visible: true
})

describe('window-open-file remote discovery invariants', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['folder-kind repo root', 'repo-folder::/srv/folder-project'],
    [
      'folder-kind repo workspace instance',
      'repo-folder::/srv/folder-project::workspace:11111111-2222-3333-4444-555555555555'
    ]
  ])(
    'waits and kickstarts targeted worktree discovery for paired %s',
    async (_label, workspaceKey) => {
      const repoId = 'repo-folder'
      const folderPath = '/srv/folder-project'
      const repo: Repo = {
        id: repoId,
        path: folderPath,
        displayName: 'Folder Project',
        badgeColor: '#3b82f6',
        addedAt: 1,
        kind: 'folder',
        executionHostId: HOST_ID
      }
      const file = makeFile('f-1', `${folderPath}/hello.txt`, workspaceKey)
      const tab = makeTab('t-1', 'g-1', 'f-1', workspaceKey)
      const fetchWorktrees = vi.fn().mockResolvedValue(true)
      const store = createDiscoveryStore({
        repos: [repo],
        activeGroupIdByWorktree: { [workspaceKey]: 'g-1' },
        groupsByWorktree: {
          [workspaceKey]: [
            { id: 'g-1', worktreeId: workspaceKey, tabOrder: ['t-1'], activeTabId: 't-1' }
          ]
        },
        unifiedTabsByWorktree: { [workspaceKey]: [tab] },
        openFiles: [file],
        fetchWorktrees
      })

      const handler = createWindowOpenFileRequestHandler({
        getState: store.getState,
        subscribe: store.subscribe,
        activateWorkspace: (wtId, executionHostId) => {
          if (!findKnownWorktreeById(store.getState(), wtId, executionHostId)) {
            return
          }
          store.mutate((s) => ({
            ...s,
            activeWorktreeId: wtId,
            activeWorkspaceExecutionHostId: executionHostId,
            activeView: 'terminal'
          }))
        },
        flashTab: vi.fn(),
        getViewReadiness: () => 'ready',
        subscribeViewReadiness: () => () => {},
        kickstartDiscovery: (display, state) =>
          tryKickstartWorkspaceDiscovery(store.getState, display, state),
        nextFrame: (cb) => {
          cb()
          return () => {}
        }
      })

      let settled = false
      const pending = handler({
        attempt: 'folder-repo-1',
        expiresAt: Date.now() + 5000,
        groupId: 'g-1',
        tabId: 't-1',
        request: {
          v: 1,
          id: 1,
          budgetMs: 5000,
          op: 'openFile',
          display: { hostId: HOST_ID, workspaceKey },
          windowKey: 'w-new',
          action: { kind: 'navigate', view: { tabId: 't-1', entityId: 'f-1' } }
        }
      }).then((res) => {
        settled = true
        return res
      })

      await Promise.resolve()
      expect(settled).toBe(false)
      expect(fetchWorktrees).toHaveBeenCalledTimes(1)
      expect(fetchWorktrees).toHaveBeenCalledWith(repoId, {
        executionHostId: HOST_ID,
        suppressRemoteLineageRefresh: true
      })

      store.mutate((s) => ({
        ...s,
        detectedWorktreesByRepo: {
          ...s.detectedWorktreesByRepo,
          [repoId]: {
            repoId,
            repoKind: 'folder',
            authoritative: true,
            source: 'git',
            worktrees: [makeDetected(workspaceKey, repoId, folderPath)]
          }
        }
      }))

      expect(await pending).toEqual({ status: 'completed', stage: 'navigated', tabId: 't-1' })
      expect(store.getState().activeWorktreeId).toBe(workspaceKey)
      expect(store.getState().activeWorkspaceExecutionHostId).toBe(HOST_ID)
      expect(store.listenerCount()).toBe(0)
    }
  )

  it('waits for paired folder workspace even with a local twin, kickstarts targeted fetch, and rejects confirmed absence', async () => {
    const folderId = 'fw-twin'
    const workspaceKey = `folder:${folderId}`
    const makeGroup = (id: string, name: string, executionHostId?: string): ProjectGroup => ({
      id,
      name,
      parentPath: null,
      parentGroupId: null,
      createdFrom: 'manual',
      tabOrder: 0,
      isCollapsed: false,
      color: null,
      createdAt: 1,
      updatedAt: 1,
      ...(executionHostId ? { executionHostId } : {})
    })
    const makeFolder = (
      id: string,
      projectGroupId: string,
      folderPath: string,
      name: string,
      executionHostId: ExecutionHostId
    ): FolderWorkspace => ({
      id,
      projectGroupId,
      name,
      folderPath,
      executionHostId,
      linkedTask: null,
      comment: '',
      isArchived: false,
      isUnread: false,
      isPinned: false,
      sortOrder: 0,
      lastActivityAt: 1,
      createdAt: 1,
      updatedAt: 1
    })
    const localGroup = makeGroup('pg-local', 'Local')
    const localFolder = makeFolder(folderId, localGroup.id, '/local/twin', 'Local Twin', 'local')
    const remoteGroup = makeGroup('pg-remote', 'Remote', HOST_ID)
    const remoteFolder = makeFolder(folderId, remoteGroup.id, '/srv/twin', 'Remote Twin', HOST_ID)
    const file = makeFile('f-fw', '/srv/twin/notes.ts', workspaceKey)
    const tab = makeTab('t-fw', 'g-1', 'f-fw', workspaceKey)
    const fetchOrder: string[] = []
    const fetchProjectGroups = vi.fn().mockImplementation(async () => {
      fetchOrder.push('groups')
    })
    const fetchFolderWorkspaces = vi.fn().mockImplementation(async () => {
      fetchOrder.push('folders')
    })
    const store = createDiscoveryStore({
      projectGroups: [localGroup],
      folderWorkspaces: [localFolder],
      runtimeEnvironments: [],
      activeGroupIdByWorktree: { [workspaceKey]: 'g-1' },
      groupsByWorktree: {
        [workspaceKey]: [
          { id: 'g-1', worktreeId: workspaceKey, tabOrder: ['t-fw'], activeTabId: 't-fw' }
        ]
      },
      unifiedTabsByWorktree: { [workspaceKey]: [tab] },
      openFiles: [file],
      fetchProjectGroups,
      fetchFolderWorkspaces
    })

    const handler = createWindowOpenFileRequestHandler({
      getState: store.getState,
      subscribe: store.subscribe,
      activateWorkspace: (wsId, executionHostId) => {
        if (!findFolderWorkspaceOwner(store.getState(), folderId, executionHostId)) {
          return
        }
        store.mutate((s) => ({
          ...s,
          activeWorktreeId: wsId,
          activeWorkspaceExecutionHostId: executionHostId,
          activeView: 'terminal'
        }))
      },
      flashTab: vi.fn(),
      getViewReadiness: () => 'ready',
      subscribeViewReadiness: () => () => {},
      kickstartDiscovery: (display, state) =>
        tryKickstartWorkspaceDiscovery(store.getState, display, state),
      nextFrame: (cb) => {
        cb()
        return () => {}
      }
    })

    let settled = false
    const pending = handler({
      attempt: 'fw-1',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-fw',
      request: {
        v: 1,
        id: 2,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId: HOST_ID, workspaceKey },
        windowKey: 'w-new',
        action: { kind: 'navigate', view: { tabId: 't-fw', entityId: 'f-fw' } }
      }
    }).then((res) => {
      settled = true
      return res
    })

    await Promise.resolve()
    // Must not falsely abort with display_mismatch because of the already-hydrated local twin.
    expect(settled).toBe(false)
    // Targeted kickstart waits until runtimeEnvironments registers ENV_ID so fence identity is stable.
    expect(fetchProjectGroups).not.toHaveBeenCalled()

    store.mutate((s) => ({
      ...s,
      runtimeEnvironments: [
        {
          id: ENV_ID,
          name: 'Paired',
          createdAt: 1,
          updatedAt: 1,
          pairingRevision: 1,
          lastUsedAt: null,
          runtimeId: 'rt-paired',
          endpoints: [],
          preferredEndpointId: 'ep-1'
        }
      ]
    }))
    await vi.waitFor(() => expect(fetchOrder).toEqual(['groups', 'folders']))
    expect(fetchProjectGroups).toHaveBeenCalledWith({ runtimeEnvironmentId: ENV_ID })
    expect(fetchFolderWorkspaces).toHaveBeenCalledWith({ runtimeEnvironmentId: ENV_ID })

    store.mutate((s) => ({
      ...s,
      projectGroups: [...s.projectGroups, remoteGroup],
      folderWorkspaces: [...s.folderWorkspaces, remoteFolder]
    }))

    expect(await pending).toEqual({ status: 'completed', stage: 'navigated', tabId: 't-fw' })
    expect(store.getState().activeWorktreeId).toBe(workspaceKey)
    expect(store.getState().activeWorkspaceExecutionHostId).toBe(HOST_ID)
    expect(store.listenerCount()).toBe(0)

    // When the remote folder catalog loads without the folder, the local twin causes a clean display_mismatch.
    store.mutate((s) => ({
      ...s,
      activeWorktreeId: null,
      activeWorkspaceExecutionHostId: null,
      folderWorkspaces: [localFolder],
      projectGroups: [localGroup]
    }))
    const fence = claimHostCatalogFence(store.getState, 'folder-workspaces', {
      kind: 'environment',
      environmentId: ENV_ID
    })
    store.mutate((s) => ({
      ...s,
      folderWorkspaceCatalogByHost: withHostCatalogIdentity(
        s.folderWorkspaceCatalogByHost,
        HOST_ID,
        fence
      )
    }))
    const absentResult = await handler({
      attempt: 'fw-2',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-fw',
      request: {
        v: 1,
        id: 3,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId: HOST_ID, workspaceKey },
        windowKey: 'w-new',
        action: { kind: 'navigate', view: { tabId: 't-fw', entityId: 'f-fw' } }
      }
    })
    expect(absentResult).toEqual({ status: 'notExecuted', reason: 'display_mismatch' })
  })

  it('keeps transient retryable startup load errors in loading state and fails terminal errors immediately', () => {
    const editFile = { mode: 'edit' as const }
    const mdFile = { mode: 'markdown-preview' as const }

    expect(
      computeEditorActiveViewReadiness(
        editFile,
        { content: '', isBinary: false, loadError: WORKTREE_OWNER_NOT_READY_ERROR },
        undefined,
        false
      )
    ).toBe('loading')
    expect(
      computeEditorActiveViewReadiness(
        mdFile,
        {
          content: '',
          isBinary: false,
          loadError: 'selector missing',
          loadErrorCode: WORKTREE_HOST_SELECTOR_NOT_FOUND_CODE
        },
        undefined,
        false
      )
    ).toBe('loading')

    expect(
      computeEditorActiveViewReadiness(
        editFile,
        { content: '', isBinary: false, loadError: WORKTREE_OWNER_UNREACHABLE_ERROR },
        undefined,
        false
      )
    ).toBe('failed')
    expect(
      computeEditorActiveViewReadiness(
        editFile,
        {
          content: '',
          isBinary: false,
          loadError: WORKTREE_HOST_UNRESOLVED_ERROR,
          loadErrorCode: WORKTREE_HOST_UNRESOLVED_CODE
        },
        undefined,
        false
      )
    ).toBe('failed')
    expect(
      computeEditorActiveViewReadiness(
        editFile,
        { content: '', isBinary: false, loadError: 'ENOENT: no such file or directory' },
        undefined,
        false
      )
    ).toBe('failed')

    const prevStartupCompleted = useAppStore.getState().startupWorktreeRefreshCompleted
    try {
      useAppStore.setState({ startupWorktreeRefreshCompleted: false })
      const startupOwnerErr = normalizeStartupLoadFailureError(new Error(getOwnerChangedMessage()))
      expect(startupOwnerErr instanceof Error ? startupOwnerErr.message : startupOwnerErr).toBe(
        WORKTREE_OWNER_NOT_READY_ERROR
      )
      useAppStore.setState({ startupWorktreeRefreshCompleted: true })
      const postStartupOwnerErr = normalizeStartupLoadFailureError(
        new Error(getOwnerChangedMessage())
      )
      expect(
        postStartupOwnerErr instanceof Error ? postStartupOwnerErr.message : postStartupOwnerErr
      ).toBe(getOwnerChangedMessage())
    } finally {
      useAppStore.setState({ startupWorktreeRefreshCompleted: prevStartupCompleted })
    }
  })
})
