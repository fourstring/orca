import { describe, expect, it, vi } from 'vitest'
import { workspaceIdentityOf } from '../../../../shared/window-ownership/window-claims'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { Repo } from '../../../../shared/repository/repo-types'
import { isWorktreeRetiredByRemoval } from '../../../../shared/worktree/removal/removal-visibility'
import type {
  DetectedWorktree,
  DetectedWorktreeListResult,
  Worktree
} from '../../../../shared/worktree/types'
import type { AppState } from '@/store/types'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { PendingEditorReveal } from '@/store/slices/editor/types/pending-editor-reveal'
import type { EditorActiveViewReadiness } from '@/components/editor/loading/editor-active-view-readiness'
import { findKnownWorktreeById } from '@/store/slices/worktrees/listing/detected-worktree-meta'
import type { Tab } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import {
  buildTabViewModeRefForFile,
  readTabViewModeOverride
} from '@/components/editor/view-state-handoff/tab-view-mode-overrides'
import { createWindowOpenFileRequestHandler } from './window-open-file-request-handler'

function createFakeStore(initial: {
  activeWorktreeId: string | null
  workspaceKey?: string
  activeWorkspaceExecutionHostId?: ExecutionHostId | null
  activeGroupId: string
  groups: { id: string; activeTabId: string | null }[]
  tabs: Tab[]
  openFiles: OpenFile[]
  repos?: Repo[]
  worktreesByRepo?: Record<string, Worktree[]>
  detectedWorktreesByRepo?: Record<string, DetectedWorktreeListResult>
  workspaceSessionReady?: boolean
  startupWorktreeRefreshCompleted?: boolean
}) {
  const listeners = new Set<(state: AppState) => void>()
  const markdownModes: Record<string, string> = {}
  const openFileCalls: string[] = []
  const workspaceKey = initial.workspaceKey ?? initial.activeWorktreeId ?? ''
  let state = {
    activeWorktreeId: initial.activeWorktreeId,
    activeWorkspaceExecutionHostId:
      initial.activeWorkspaceExecutionHostId === undefined
        ? ('local' as ExecutionHostId | null)
        : initial.activeWorkspaceExecutionHostId,
    activeView: 'terminal' as AppState['activeView'],
    workspaceSessionReady: initial.workspaceSessionReady ?? true,
    startupWorktreeRefreshCompleted: initial.startupWorktreeRefreshCompleted ?? true,
    pendingEditorReveal: null as PendingEditorReveal | null,
    activeGroupIdByWorktree: { [workspaceKey]: initial.activeGroupId } as Record<string, string>,
    groupsByWorktree: {
      [workspaceKey]: initial.groups.map((g) => ({
        id: g.id,
        tabOrder: initial.tabs.filter((t) => t.groupId === g.id).map((t) => t.id),
        activeTabId: g.activeTabId
      }))
    } as Record<string, { id: string; tabOrder: string[]; activeTabId: string | null }[]>,
    unifiedTabsByWorktree: { [workspaceKey]: initial.tabs } as Record<string, Tab[]>,
    openFiles: initial.openFiles,
    repos: initial.repos ?? ([] as Repo[]),
    worktreesByRepo: initial.worktreesByRepo ?? ({} as Record<string, Worktree[]>),
    detectedWorktreesByRepo:
      initial.detectedWorktreesByRepo ?? ({} as Record<string, DetectedWorktreeListResult>),
    repoCatalogByHost: {} as AppState['repoCatalogByHost'],
    worktreeCatalogAuthorityByRepoHost: {} as AppState['worktreeCatalogAuthorityByRepoHost'],
    deleteStateByWorktreeId: {} as AppState['deleteStateByWorktreeId'],
    removedRuntimeEnvironmentIds: new Set<string>(),
    runtimeStatusByEnvironmentId: new Map(),
    folderWorkspaces: [],
    projectGroups: [],
    floatingWorkspacePath: null as string | null,
    runtimeEnvironments: [],
    restoredRuntimeHostIdByWorkspaceSessionKey: {},
    focusGroup: (wt: string, groupId: string) => {
      state = {
        ...state,
        activeGroupIdByWorktree: { ...state.activeGroupIdByWorktree, [wt]: groupId }
      }
      emit()
    },
    activateTab: (tabId: string, opts?: { worktreeId?: string }) => {
      const wt = opts?.worktreeId ?? state.activeWorktreeId
      if (!wt) {
        return
      }
      const tab = state.unifiedTabsByWorktree[wt]?.find((t) => t.id === tabId)
      if (!tab) {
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
    setMarkdownViewMode: (fileId: string, mode: string) => {
      markdownModes[fileId] = mode
    },
    setPendingEditorReveal: (reveal: PendingEditorReveal | null) => {
      state = { ...state, pendingEditorReveal: reveal }
      emit()
    },
    openFile: (file: { filePath: string }) => {
      openFileCalls.push(file.filePath)
    }
  }
  const emit = () => {
    for (const listener of listeners) {
      listener(state as unknown as AppState)
    }
  }
  return {
    getState: () => state as unknown as AppState,
    subscribe: (listener: (s: AppState) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    mutate: (fn: (s: typeof state) => typeof state) => {
      state = fn(state)
      emit()
    },
    listenerCount: () => listeners.size,
    markdownModes,
    openFileCalls
  }
}

const makeTab = (id: string, groupId: string, entityId: string, worktreeId = 'wt-1'): Tab => ({
  id,
  groupId,
  entityId,
  worktreeId,
  contentType: 'editor',
  label: 'doc.md',
  customLabel: null,
  color: null,
  sortOrder: 0,
  isPinned: false,
  isPreview: false,
  createdAt: 1
})

const makeFile = (
  id: string,
  filePath: string,
  language: string,
  worktreeId = 'wt-1'
): OpenFile => ({
  id,
  worktreeId,
  filePath,
  relativePath: filePath.split('/').at(-1) ?? filePath,
  language,
  isDirty: false,
  mode: 'edit'
})

describe('window-open-file-request-handler invariants', () => {
  it('answers placement live active group and replies navigated only after onApplied', async () => {
    const file = makeFile('f-1', '/repo/README.md', 'markdown')
    const tab1 = makeTab('t-1', 'g-1', 'f-1')
    const tab2 = makeTab('t-2', 'g-2', 'f-1')
    const store = createFakeStore({
      activeWorktreeId: 'wt-1',
      activeGroupId: 'g-2',
      groups: [
        { id: 'g-1', activeTabId: 't-1' },
        { id: 'g-2', activeTabId: 't-2' }
      ],
      tabs: [tab1, tab2],
      openFiles: [file]
    })
    let capturedReveal:
      | { viewStateId?: string; canApply?: () => boolean; onApplied?: () => void }
      | undefined
    const handler = createWindowOpenFileRequestHandler({
      getState: store.getState,
      subscribe: store.subscribe,
      activateWorkspace: vi.fn(),
      flashTab: vi.fn(),
      nextFrame: (cb) => {
        cb()
        return () => {}
      },
      scheduleReveal: (_get, _path, _line, _col, _fileId, options) => {
        capturedReveal = options
      }
    })

    const placement = await handler({
      attempt: 'a1',
      expiresAt: Date.now() + 5000,
      request: {
        v: 1,
        id: 1,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId: 'local', workspaceKey: 'wt-1' },
        windowKey: 'w2',
        action: { kind: 'placement' }
      }
    })
    expect(placement).toEqual({ status: 'selection', activeGroupId: 'g-2' })

    let settled = false
    const navPromise = handler({
      attempt: 'a2',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-1',
      request: {
        v: 1,
        id: 2,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId: 'local', workspaceKey: 'wt-1' },
        windowKey: 'w2',
        action: {
          kind: 'navigate',
          view: { tabId: 't-1', entityId: 'f-1' },
          position: { line: 12, column: 4 }
        }
      }
    }).then((res) => {
      settled = true
      return res
    })

    await Promise.resolve()
    // Must NOT reply navigated before onApplied fires, and target must never double-open.
    expect(settled).toBe(false)
    expect(store.openFileCalls).toEqual([])
    expect(capturedReveal?.viewStateId).toBe('t-1')
    expect(capturedReveal?.canApply?.()).toBe(true)
    // C5: sibling split tab2 must not inherit tab1's markdown source-mode override.
    const displayId = workspaceIdentityOf('local', 'wt-1')
    const ref1 = buildTabViewModeRefForFile(file, 't-1', displayId)!
    const ref2 = buildTabViewModeRefForFile(file, 't-2', displayId)!
    expect(readTabViewModeOverride(ref1)?.markdownViewMode).toBe('source')
    expect(readTabViewModeOverride(ref2)?.markdownViewMode).toBeUndefined()

    capturedReveal?.onApplied?.()
    expect(await navPromise).toEqual({
      status: 'completed',
      stage: 'navigated',
      tabId: 't-1'
    })
  })

  it('B5: permanently invalidates stale reveal on switch-back and never clears newer request', async () => {
    const file = makeFile('f-1', '/repo/app.ts', 'typescript')
    const tab1 = makeTab('t-1', 'g-1', 'f-1')
    const other = makeTab('t-other', 'g-1', 'f-other')
    const store = createFakeStore({
      activeWorktreeId: 'wt-1',
      activeGroupId: 'g-1',
      groups: [{ id: 'g-1', activeTabId: 't-1' }],
      tabs: [tab1, other],
      openFiles: [file]
    })
    let firstCanApply: (() => boolean) | undefined
    const handler = createWindowOpenFileRequestHandler({
      getState: store.getState,
      subscribe: store.subscribe,
      activateWorkspace: vi.fn(),
      flashTab: vi.fn(),
      scheduleReveal: (get, filePath, line, column, fileId, options) => {
        if (!firstCanApply) {
          firstCanApply = options?.canApply
        }
        get().setPendingEditorReveal({
          filePath,
          fileId,
          line,
          column: column ?? 1,
          matchLength: 0,
          ...options
        })
      }
    })
    const first = handler({
      attempt: 'a1',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-1',
      request: {
        v: 1,
        id: 1,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId: 'local', workspaceKey: 'wt-1' },
        windowKey: 'w2',
        action: {
          kind: 'navigate',
          view: { tabId: 't-1', entityId: 'f-1' },
          position: { line: 20, column: 1 }
        }
      }
    })
    await Promise.resolve()
    expect(store.getState().pendingEditorReveal?.line).toBe(20)
    // User switches away before Monaco finishes revealing, then switches back within expiresAt.
    store.getState().activateTab('t-other', { worktreeId: 'wt-1' })
    expect(firstCanApply?.()).toBe(false)
    expect(await first).toEqual({ status: 'notExecuted', reason: 'cancelled' })
    expect(store.getState().pendingEditorReveal).toBeNull()
    store.getState().activateTab('t-1', { worktreeId: 'wt-1' })
    expect(firstCanApply?.()).toBe(false)

    // Newer click supersedes older click without its own pending reveal being wiped.
    const older = handler({
      attempt: 'a2',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-1',
      request: {
        v: 1,
        id: 2,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId: 'local', workspaceKey: 'wt-1' },
        windowKey: 'w2',
        action: {
          kind: 'navigate',
          view: { tabId: 't-1', entityId: 'f-1' },
          position: { line: 30, column: 1 }
        }
      }
    })
    await Promise.resolve()
    const newer = handler({
      attempt: 'a3',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-1',
      request: {
        v: 1,
        id: 3,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId: 'local', workspaceKey: 'wt-1' },
        windowKey: 'w2',
        action: {
          kind: 'navigate',
          view: { tabId: 't-1', entityId: 'f-1' },
          position: { line: 55, column: 2 }
        }
      }
    })
    await Promise.resolve()
    expect(await older).toEqual({ status: 'notExecuted', reason: 'cancelled' })
    const activeReveal = store.getState().pendingEditorReveal
    expect(activeReveal?.line).toBe(55)
    expect(activeReveal?.canApply?.()).toBe(true)
    activeReveal?.onApplied?.()
    expect(await newer).toEqual({ status: 'completed', stage: 'navigated', tabId: 't-1' })
  })

  it('B4: waits for real target view readiness without position and refuses on load error', async () => {
    const file = makeFile('f-1', '/repo/app.ts', 'typescript')
    const tab1 = makeTab('t-1', 'g-1', 'f-1')
    const store = createFakeStore({
      activeWorktreeId: 'wt-1',
      activeGroupId: 'g-1',
      groups: [{ id: 'g-1', activeTabId: 't-1' }],
      tabs: [tab1],
      openFiles: [file]
    })
    let readiness: EditorActiveViewReadiness | null = 'loading'
    const readinessListeners = new Set<() => void>()
    const setReadiness = (next: EditorActiveViewReadiness | null) => {
      readiness = next
      readinessListeners.forEach((listener) => listener())
    }
    const flashTab = vi.fn()
    const handler = createWindowOpenFileRequestHandler({
      getState: store.getState,
      subscribe: store.subscribe,
      activateWorkspace: vi.fn(),
      flashTab,
      getViewReadiness: (tabId, fileId) => (tabId === 't-1' && fileId === 'f-1' ? readiness : null),
      subscribeViewReadiness: (listener) => {
        readinessListeners.add(listener)
        return () => void readinessListeners.delete(listener)
      },
      nextFrame: (cb) => {
        cb()
        return () => {}
      }
    })

    let settled = false
    const coldOpen = handler({
      attempt: 'a4',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-1',
      request: {
        v: 1,
        id: 4,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId: 'local', workspaceKey: 'wt-1' },
        windowKey: 'w2',
        action: { kind: 'navigate', view: { tabId: 't-1', entityId: 'f-1' } }
      }
    }).then((res) => {
      settled = true
      return res
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    setReadiness('ready')
    expect(await coldOpen).toEqual({ status: 'completed', stage: 'navigated', tabId: 't-1' })
    expect(readinessListeners.size).toBe(0)

    setReadiness('loading')
    const failedOpen = handler({
      attempt: 'a5',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-1',
      request: {
        v: 1,
        id: 5,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId: 'local', workspaceKey: 'wt-1' },
        windowKey: 'w2',
        action: { kind: 'navigate', view: { tabId: 't-1', entityId: 'f-1' } }
      }
    })
    await Promise.resolve()
    setReadiness('failed')
    expect(await failedOpen).toEqual({ status: 'notExecuted', reason: 'window_unavailable' })
    expect(readinessListeners.size).toBe(0)

    // Target already in failed state must settle synchronously with zero leaked listeners or late flash.
    flashTab.mockClear()
    const alreadyFailed = await handler({
      attempt: 'a6',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-1',
      request: {
        v: 1,
        id: 6,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId: 'local', workspaceKey: 'wt-1' },
        windowKey: 'w2',
        action: { kind: 'navigate', view: { tabId: 't-1', entityId: 'f-1' } }
      }
    })
    expect(alreadyFailed).toEqual({ status: 'notExecuted', reason: 'window_unavailable' })
    expect(readinessListeners.size).toBe(0)
    setReadiness('ready')
    expect(flashTab).not.toHaveBeenCalled()
  })

  it('P1-A: waits for paired Git startup worktree discovery before activating, switching markdown source, and revealing 54:8', async () => {
    const hostId: ExecutionHostId = 'runtime:env-paired'
    const repoId = 'repo-paired'
    const worktreePath = '/srv/repo'
    const workspaceKey = `${repoId}::${worktreePath}`
    const repo: Repo = {
      id: repoId,
      path: worktreePath,
      displayName: 'Paired Repo',
      badgeColor: '#3b82f6',
      addedAt: 1,
      kind: 'git',
      executionHostId: hostId
    }
    const file = makeFile('f-md', `${worktreePath}/GUIDE.md`, 'markdown', workspaceKey)
    const tab = makeTab('t-md', 'g-1', 'f-md', workspaceKey)
    const store = createFakeStore({
      activeWorktreeId: null,
      workspaceKey,
      activeWorkspaceExecutionHostId: null,
      activeGroupId: 'g-1',
      groups: [{ id: 'g-1', activeTabId: 't-md' }],
      tabs: [tab],
      openFiles: [file],
      repos: [repo],
      worktreesByRepo: {},
      detectedWorktreesByRepo: {},
      workspaceSessionReady: true,
      startupWorktreeRefreshCompleted: false
    })

    const reveals: {
      filePath: string
      line: number
      column?: number
      fileId?: string
      viewStateId?: string
      canApply?: () => boolean
      onApplied?: () => void
    }[] = []
    let resolveRevealScheduled: (() => void) | null = null
    const revealScheduled = new Promise<void>((resolve) => {
      resolveRevealScheduled = resolve
    })
    const handler = createWindowOpenFileRequestHandler({
      getState: store.getState,
      subscribe: store.subscribe,
      activateWorkspace: (wtId, executionHostId) => {
        const known = findKnownWorktreeById(store.getState(), wtId, executionHostId)
        if (!known || isWorktreeRetiredByRemoval(known)) {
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
      scheduleReveal: (_get, filePath, line, column, fileId, options) => {
        reveals.push({ filePath, line, column, fileId, ...options })
        resolveRevealScheduled?.()
      }
    })

    const displayId = workspaceIdentityOf(hostId, workspaceKey)
    const refTarget = buildTabViewModeRefForFile(file, 't-md', displayId)!
    const refOther = buildTabViewModeRefForFile(file, 't-other', displayId)!

    let settled = false
    const navPromise = handler({
      attempt: 'p1-a-1',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-md',
      request: {
        v: 1,
        id: 10,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId, workspaceKey },
        windowKey: 'w-new',
        action: {
          kind: 'navigate',
          view: { tabId: 't-md', entityId: 'f-md' },
          position: { line: 54, column: 8 }
        }
      }
    }).then((res) => {
      settled = true
      return res
    })

    // While startup worktree discovery is pending (even with workspaceSessionReady=true),
    // the handler must wait without settling prematurely or fabricating success.
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(store.listenerCount()).toBe(1)
    expect(store.getState().activeWorktreeId).toBeNull()
    expect(reveals).toEqual([])
    expect(readTabViewModeOverride(refTarget)).toBeUndefined()
    expect(store.markdownModes[file.id]).toBeUndefined()

    const detectedRow: DetectedWorktree = {
      id: workspaceKey,
      repoId,
      hostId,
      runtimeOwnerEnvironmentId: 'env-paired',
      displayName: 'main',
      comment: '',
      linkedIssue: null,
      linkedPR: null,
      linkedLinearIssue: null,
      isArchived: false,
      isUnread: false,
      isPinned: false,
      sortOrder: 0,
      lastActivityAt: 1,
      path: worktreePath,
      head: 'abc123',
      branch: 'main',
      isBare: false,
      isMainWorktree: true,
      ownership: 'orca-managed',
      selectedCheckout: true,
      visible: true
    }
    store.mutate((s) => ({
      ...s,
      detectedWorktreesByRepo: {
        ...s.detectedWorktreesByRepo,
        [repoId]: {
          repoId,
          repoKind: 'git',
          authoritative: true,
          source: 'git',
          worktrees: [detectedRow]
        }
      }
    }))

    await revealScheduled
    expect(settled).toBe(false)
    expect(store.getState().activeWorktreeId).toBe(workspaceKey)
    expect(store.getState().activeWorkspaceExecutionHostId).toBe(hostId)
    expect(store.markdownModes[file.id]).toBe('source')
    expect(readTabViewModeOverride(refOther)?.markdownViewMode).toBeUndefined()
    expect(store.openFileCalls).toEqual([])
    expect(reveals).toHaveLength(1)
    expect(reveals[0]).toMatchObject({
      filePath: `${worktreePath}/GUIDE.md`,
      line: 54,
      column: 8,
      fileId: 'f-md',
      viewStateId: 't-md'
    })
    expect(reveals[0]?.canApply?.()).toBe(true)

    reveals[0]?.onApplied?.()
    expect(await navPromise).toEqual({
      status: 'completed',
      stage: 'navigated',
      tabId: 't-md'
    })
    expect(store.listenerCount()).toBe(0)

    // Superseding during pending discovery releases the old wait; finishing startup catalog
    // with the row still absent must refuse cleanly without forced selection or leaked listeners.
    store.mutate((s) => ({
      ...s,
      activeWorktreeId: null,
      activeWorkspaceExecutionHostId: null,
      worktreesByRepo: {},
      detectedWorktreesByRepo: {},
      startupWorktreeRefreshCompleted: false
    }))
    const staleWait = handler({
      attempt: 'p1-a-2',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-md',
      request: {
        v: 1,
        id: 11,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId, workspaceKey },
        windowKey: 'w-new',
        action: {
          kind: 'navigate',
          view: { tabId: 't-md', entityId: 'f-md' },
          position: { line: 54, column: 8 }
        }
      }
    })
    expect(store.listenerCount()).toBe(1)

    const newerWait = handler({
      attempt: 'p1-a-3',
      expiresAt: Date.now() + 5000,
      groupId: 'g-1',
      tabId: 't-md',
      request: {
        v: 1,
        id: 12,
        budgetMs: 5000,
        op: 'openFile',
        display: { hostId, workspaceKey },
        windowKey: 'w-new',
        action: {
          kind: 'navigate',
          view: { tabId: 't-md', entityId: 'f-md' },
          position: { line: 72, column: 3 }
        }
      }
    })
    expect(await staleWait).toEqual({ status: 'notExecuted', reason: 'cancelled' })
    expect(store.listenerCount()).toBe(1)

    store.mutate((s) => ({ ...s, startupWorktreeRefreshCompleted: true }))
    expect(await newerWait).toEqual({ status: 'notExecuted', reason: 'cancelled' })
    expect(store.getState().activeWorktreeId).toBeNull()
    expect(reveals).toHaveLength(1)
    expect(store.listenerCount()).toBe(0)
  })
})
