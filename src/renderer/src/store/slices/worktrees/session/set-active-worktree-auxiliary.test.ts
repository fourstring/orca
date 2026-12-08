import { afterEach, describe, expect, it } from 'vitest'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import type { Tab, TabGroup } from '../../../../../../shared/workspace-layout/tab-groups/tab-types'
import type { TerminalTab } from '../../../../../../shared/workspace-layout/terminal-tab-types'
import type { Worktree } from '../../../../../../shared/worktree/types'
import {
  forgetWorktreeSleepIntent,
  hasWorktreeSleepIntent,
  markWorktreeSleepIntent
} from '@/lib/workspace/sleep/worktree-sleep-intent'
import { subscribeWorktreeDeselectionIntent } from '@/store/workspaces/selection/active-worktree-deselection-intent'
import { captureWorkspaceEmptiedReaction } from '@/lib/workspace/tabs/close/workspace-emptied-reaction'
import { useAppStore } from '@/store/index'
import { createTestStore } from '../../../testing/app-store-test-fixture'

const REPO_1: Repo = {
  id: 'repo-1',
  path: '/repos/one',
  displayName: 'Repo One',
  badgeColor: '#111111',
  addedAt: 1,
  executionHostId: 'local'
}

const REPO_2: Repo = {
  id: 'repo-2',
  path: '/repos/two',
  displayName: 'Repo Two',
  badgeColor: '#222222',
  addedAt: 2,
  executionHostId: 'local'
}

function makeWorktree(id: string, repoId: string, path: string): Worktree {
  return {
    id,
    repoId,
    path,
    head: 'abc1234',
    branch: 'refs/heads/main',
    isBare: false,
    isMainWorktree: false,
    displayName: id,
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0,
    hostId: 'local'
  }
}

function makeDeadTerminalTab(id: string, worktreeId: string, generation: number): TerminalTab {
  return {
    id,
    ptyId: null,
    worktreeId,
    title: 'Terminal 1',
    customTitle: null,
    color: null,
    sortOrder: 0,
    createdAt: 100,
    generation
  }
}

function seedAuxiliaryFixture() {
  const store = createTestStore()
  const wt1 = makeWorktree('wt-1', REPO_1.id, '/repos/one/wt-1')
  const wt2 = makeWorktree('wt-2', REPO_2.id, '/repos/two/wt-2')
  const deadTab = makeDeadTerminalTab('tab-wt-2', 'wt-2', 3)
  const groupId = 'group-wt-2'
  const unifiedTab: Tab = {
    id: deadTab.id,
    entityId: deadTab.id,
    groupId,
    worktreeId: 'wt-2',
    contentType: 'terminal',
    label: deadTab.title,
    customLabel: null,
    color: null,
    sortOrder: 0,
    createdAt: deadTab.createdAt
  }
  const group: TabGroup = {
    id: groupId,
    worktreeId: 'wt-2',
    activeTabId: deadTab.id,
    tabOrder: [deadTab.id]
  }

  store.setState({
    repos: [REPO_1, REPO_2],
    worktreesByRepo: {
      [REPO_1.id]: [wt1],
      [REPO_2.id]: [wt2]
    },
    activeRepoId: REPO_1.id,
    activeWorktreeId: 'wt-1',
    activeWorkspaceKey: 'worktree:wt-1',
    activeWorkspaceExecutionHostId: 'local',
    everActivatedWorktreeIds: new Set(['wt-1']),
    tabsByWorktree: {
      'wt-2': [deadTab]
    },
    unifiedTabsByWorktree: {
      'wt-2': [unifiedTab]
    },
    groupsByWorktree: {
      'wt-2': [group]
    },
    activeGroupIdByWorktree: {
      'wt-2': groupId
    },
    layoutByWorktree: {
      'wt-2': { type: 'leaf', groupId }
    },
    ptyIdsByTabId: {},
    worktreeCardProperties: []
  })
  markWorktreeSleepIntent('wt-2')
  return store
}

describe('setActiveWorktree({ auxiliaryViewOnly: true })', () => {
  afterEach(() => {
    forgetWorktreeSleepIntent('wt-2')
  })

  it('switches active worktree and repo without waking dead terminals, marking activation, or clearing sleep intent', () => {
    const store = seedAuxiliaryFixture()

    const changed = store
      .getState()
      .setActiveWorktree('wt-2', undefined, { auxiliaryViewOnly: true })
    const state = store.getState()
    const tab = state.tabsByWorktree['wt-2']?.[0]

    expect(changed).toBe(true)
    expect(state.activeWorktreeId).toBe('wt-2')
    expect(state.activeWorkspaceKey).toBe('worktree:wt-2')
    expect(state.activeWorkspaceExecutionHostId).toBeNull()
    expect(state.activeRepoId).toBe('repo-2')
    expect(state.activeTabId).toBe('tab-wt-2')
    expect(state.activeTabType).toBe('terminal')
    expect(state.everActivatedWorktreeIds.has('wt-2')).toBe(false)
    expect(tab?.generation).toBe(3)
    expect(tab?.pendingActivationSpawn).toBeUndefined()
    expect(hasWorktreeSleepIntent('wt-2')).toBe(true)
  })

  it('wakes dead terminals and clears sleep intent on normal activation for the same fixture', () => {
    const store = seedAuxiliaryFixture()

    store.getState().setActiveWorktree('wt-2', 'local')
    const state = store.getState()
    const tab = state.tabsByWorktree['wt-2']?.[0]

    expect(state.activeWorktreeId).toBe('wt-2')
    expect(state.everActivatedWorktreeIds.has('wt-2')).toBe(true)
    expect(tab?.generation).toBe(4)
    expect(tab?.pendingActivationSpawn).toBe(true)
    expect(hasWorktreeSleepIntent('wt-2')).toBe(false)
  })

  it('suppresses cancelActiveWorktreeRemoval when clearing selection in auxiliaryViewOnly mode', () => {
    const store = seedAuxiliaryFixture()
    let deselectionEvents = 0
    const unsubscribe = subscribeWorktreeDeselectionIntent(() => {
      deselectionEvents += 1
    })

    try {
      store.getState().setActiveWorktree(null, undefined, { auxiliaryViewOnly: true })
      expect(store.getState().activeWorktreeId).toBeNull()
      expect(store.getState().activeWorkspaceKey).toBeNull()
      expect(store.getState().activeWorkspaceExecutionHostId).toBeNull()
      expect(deselectionEvents).toBe(0)

      store.getState().setActiveWorktree(null)
      expect(deselectionEvents).toBe(1)
    } finally {
      unsubscribe()
    }
  })
})

function withWindowRole(role: 'primary' | 'auxiliary-workbench', run: () => void): void {
  const hadWindow = 'window' in globalThis
  const previousWindow = globalThis.window
  const baseWindow = hadWindow && previousWindow ? previousWindow : undefined
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      ...baseWindow,
      api: {
        ...baseWindow?.api,
        windows: {
          ...baseWindow?.api?.windows,
          bootstrap: {
            windowId: role === 'auxiliary-workbench' ? 'win_aux_1' : 'win_primary',
            role,
            slotKey: role === 'auxiliary-workbench' ? 'right-sidebar' : 'primary',
            surfaceKind: role === 'auxiliary-workbench' ? 'right-sidebar' : null
          }
        }
      }
    }
  })
  try {
    run()
  } finally {
    if (hadWindow) {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: previousWindow
      })
    } else {
      Reflect.deleteProperty(globalThis, 'window')
    }
  }
}

describe('auxiliary workbench last-editor close preserves bound workspace', () => {
  it('keeps activeWorktreeId intact across closeUnifiedTab, closeFile, closeAllFiles, and emptied reaction in auxiliary windows while still clearing in primary', () => {
    const seedSingleEditor = (store: ReturnType<typeof createTestStore>) => {
      const wt1 = makeWorktree('wt-1', REPO_1.id, '/repos/one/wt-1')
      store.setState({
        repos: [REPO_1],
        worktreesByRepo: { [REPO_1.id]: [wt1] },
        activeRepoId: REPO_1.id,
        activeWorktreeId: 'wt-1',
        activeWorkspaceKey: 'worktree:wt-1',
        activeWorkspaceExecutionHostId: 'local',
        tabsByWorktree: {},
        browserTabsByWorktree: {},
        openFiles: [
          {
            id: '/repos/one/wt-1/README.md',
            filePath: '/repos/one/wt-1/README.md',
            relativePath: 'README.md',
            worktreeId: 'wt-1',
            language: 'markdown',
            isDirty: false,
            mode: 'edit'
          }
        ],
        activeFileId: '/repos/one/wt-1/README.md',
        activeFileIdByWorktree: { 'wt-1': '/repos/one/wt-1/README.md' },
        activeTabType: 'editor',
        activeTabTypeByWorktree: { 'wt-1': 'editor' }
      })
      return store.getState().createUnifiedTab('wt-1', 'editor', {
        entityId: '/repos/one/wt-1/README.md',
        label: 'README.md'
      })
    }

    withWindowRole('auxiliary-workbench', () => {
      const store = createTestStore()
      const tab = seedSingleEditor(store)
      store.getState().closeUnifiedTab(tab.id)
      expect(store.getState().openFiles).toHaveLength(0)
      expect(store.getState().activeWorktreeId).toBe('wt-1')
      expect(store.getState().activeWorkspaceKey).toBe('worktree:wt-1')

      seedSingleEditor(store)
      store.getState().closeAllFiles()
      expect(store.getState().openFiles).toHaveLength(0)
      expect(store.getState().activeWorktreeId).toBe('wt-1')

      const prevActive = useAppStore.getState().activeWorktreeId
      try {
        useAppStore.setState({ activeWorktreeId: 'wt-1', unifiedTabsByWorktree: { 'wt-1': [] } })
        captureWorkspaceEmptiedReaction('wt-1')()
        expect(useAppStore.getState().activeWorktreeId).toBe('wt-1')
      } finally {
        useAppStore.setState({ activeWorktreeId: prevActive })
      }
    })

    withWindowRole('primary', () => {
      const store = createTestStore()
      const tab = seedSingleEditor(store)
      store.getState().closeUnifiedTab(tab.id)
      expect(store.getState().openFiles).toHaveLength(0)
      expect(store.getState().activeWorktreeId).toBeNull()
    })
  })
})
