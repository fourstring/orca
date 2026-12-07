import { describe, expect, it } from 'vitest'
import { getDefaultPersistedState } from '../../../shared/orca-profiles/constants'
import type { PersistedUIState } from '../../../shared/orca-profiles/persisted-ui-state-types'
import { removeSourceRepo } from '../../orca-profiles/project-transfer/profile-project-source-removal'
import { pruneDeregisteredRepoUiResidue } from '../loading-store/project-catalog/repo-lifecycle-ui-residue'
import { getPersistedUI } from './ui-state-read'
import { updatePersistedUI } from './ui-state-update'
import {
  applyWorktreeKeyedUIPatch,
  computeWorktreeKeyedUIPreferencePatch,
  patchStoreWorktreeKeyedUIPreference,
  resolveBatchedUIUpdateWithWorktreeKeyedPatches,
  type WorktreeKeyedUIPreferenceStoreLike
} from './worktree-keyed-ui-patch'

function createRealUIStore(): {
  store: WorktreeKeyedUIPreferenceStoreLike
  notifications: PersistedUIState[]
  getSaveCount: () => number
} {
  const state = getDefaultPersistedState('/profile')
  const notifications: PersistedUIState[] = []
  let saveCount = 0
  const getUI = (): PersistedUIState => getPersistedUI(state, state.ui.activeView)
  const store: WorktreeKeyedUIPreferenceStoreLike = {
    getUI,
    updateUI: (updates) =>
      updatePersistedUI(
        {
          state,
          removeRetainedBlob: () => {},
          setActiveView: () => false,
          getUI,
          scheduleSave: () => {
            saveCount += 1
          },
          notifyUIChanged: () => {
            notifications.push(getUI())
          }
        },
        updates
      )
  }
  return { store, notifications, getSaveCount: () => saveCount }
}

describe('worktree-keyed-ui-patch', () => {
  it('merges interleaved writes from two windows and removes deleted keys explicitly', () => {
    const { store, notifications, getSaveCount } = createRealUIStore()

    // Window 1 sets wt-A while Window 2 concurrently sets wt-B on showDotfilesByWorktree.
    patchStoreWorktreeKeyedUIPreference(store, {
      field: 'showDotfilesByWorktree',
      set: { 'wt-A': true }
    })
    patchStoreWorktreeKeyedUIPreference(store, {
      field: 'showDotfilesByWorktree',
      set: { 'wt-B': true }
    })
    expect(store.getUI().showDotfilesByWorktree).toEqual({
      'wt-A': true,
      'wt-B': true
    })

    // Window 1 resets wt-A to default by deleting the key rather than setting false.
    const result = patchStoreWorktreeKeyedUIPreference(store, {
      field: 'showDotfilesByWorktree',
      delete: ['wt-A']
    })

    expect(result.showDotfilesByWorktree).toEqual({ 'wt-B': true })
    expect('wt-A' in (result.showDotfilesByWorktree ?? {})).toBe(false)
    expect(getSaveCount()).toBe(3)
    expect(notifications).toHaveLength(3)
  })

  it('handles interleaved set and delete on gitGraphFiltersByWorktree, notificationsMutedByWorktree, and explorerDisplayRootByWorktree', () => {
    const { store } = createRealUIStore()

    patchStoreWorktreeKeyedUIPreference(store, {
      field: 'gitGraphFiltersByWorktree',
      set: { 'wt-A': ['refs/heads/main', 'refs/heads/feature'], 'wt-C': 'all' }
    })
    patchStoreWorktreeKeyedUIPreference(store, {
      field: 'gitGraphFiltersByWorktree',
      set: { 'wt-B': 'head' }
    })
    const gitResult = patchStoreWorktreeKeyedUIPreference(store, {
      field: 'gitGraphFiltersByWorktree',
      delete: ['wt-C']
    })
    expect(gitResult.gitGraphFiltersByWorktree).toEqual({
      'wt-A': ['refs/heads/feature', 'refs/heads/main'],
      'wt-B': 'head'
    })
    expect('wt-C' in (gitResult.gitGraphFiltersByWorktree ?? {})).toBe(false)

    patchStoreWorktreeKeyedUIPreference(store, {
      field: 'notificationsMutedByWorktree',
      set: { 'wt-A': true }
    })
    patchStoreWorktreeKeyedUIPreference(store, {
      field: 'notificationsMutedByWorktree',
      set: { 'wt-B': true }
    })
    const muteResult = patchStoreWorktreeKeyedUIPreference(store, {
      field: 'notificationsMutedByWorktree',
      delete: ['wt-A']
    })
    expect(muteResult.notificationsMutedByWorktree).toEqual({ 'wt-B': true })
    expect('wt-A' in (muteResult.notificationsMutedByWorktree ?? {})).toBe(false)

    patchStoreWorktreeKeyedUIPreference(store, {
      field: 'explorerDisplayRootByWorktree',
      set: { 'wt-A': '/src', 'wt-B': '/' }
    })
    const rootResult = patchStoreWorktreeKeyedUIPreference(store, {
      field: 'explorerDisplayRootByWorktree',
      delete: ['wt-A']
    })
    expect(rootResult.explorerDisplayRootByWorktree).toEqual({ 'wt-B': '/' })
    expect('wt-A' in (rootResult.explorerDisplayRootByWorktree ?? {})).toBe(false)
  })

  it('rejects malformed entry values and unsafe keys without corrupting existing entries', () => {
    const { store, getSaveCount } = createRealUIStore()

    patchStoreWorktreeKeyedUIPreference(store, {
      field: 'showDotfilesByWorktree',
      set: { 'wt-A': true }
    })

    const next = patchStoreWorktreeKeyedUIPreference(store, {
      field: 'showDotfilesByWorktree',
      set: {
        'wt-A': 'not-a-boolean',
        '': true,
        constructor: true,
        prototype: true
      }
    })
    expect(next.showDotfilesByWorktree).toEqual({ 'wt-A': true })
    expect(getSaveCount()).toBe(1)

    const baseUI = store.getUI()
    const unchanged = applyWorktreeKeyedUIPatch(baseUI, {
      field: 'gitGraphFiltersByWorktree',
      set: { 'wt-A': ['--invalid-flag-ref'] }
    })
    expect(unchanged.gitGraphFiltersByWorktree).toEqual({})
  })

  it('computes exact set and delete diffs and returns null when maps are equal', () => {
    expect(
      computeWorktreeKeyedUIPreferencePatch(
        'gitGraphFiltersByWorktree',
        { 'wt-A': ['dev', 'main'] },
        { 'wt-A': ['dev', 'main'] }
      )
    ).toBeNull()

    expect(
      computeWorktreeKeyedUIPreferencePatch(
        'showDotfilesByWorktree',
        { 'wt-A': true, 'wt-B': false },
        { 'wt-B': true, 'wt-C': true }
      )
    ).toEqual({
      field: 'showDotfilesByWorktree',
      set: { 'wt-B': true, 'wt-C': true },
      delete: ['wt-A']
    })
  })

  it('routes deregistered repo residue pruning and source repo removal through atomic key deletion', () => {
    const state = getDefaultPersistedState('/profile')
    state.ui.showDotfilesByWorktree = { 'repo-1::wt-1': true, 'repo-2::wt-2': true }
    state.ui.notificationsMutedByWorktree = { 'repo-1::wt-1': true, 'repo-2::wt-2': true }
    state.ui.explorerDisplayRootByWorktree = { 'repo-1::wt-1': '/a', 'repo-2::wt-2': '/b' }
    state.ui.gitGraphFiltersByWorktree = { 'repo-1::wt-1': 'all', 'repo-2::wt-2': 'head' }

    pruneDeregisteredRepoUiResidue(state.ui, new Set(['repo-1']))
    expect(state.ui.showDotfilesByWorktree).toEqual({ 'repo-2::wt-2': true })
    expect(state.ui.notificationsMutedByWorktree).toEqual({ 'repo-2::wt-2': true })
    expect(state.ui.explorerDisplayRootByWorktree).toEqual({ 'repo-2::wt-2': '/b' })
    expect(state.ui.gitGraphFiltersByWorktree).toEqual({ 'repo-2::wt-2': 'head' })

    const transferred = removeSourceRepo(state, 'repo-2')
    expect(transferred.ui.showDotfilesByWorktree).toEqual({})
    expect(transferred.ui.notificationsMutedByWorktree).toEqual({})
    expect(transferred.ui.explorerDisplayRootByWorktree).toEqual({})
    expect(transferred.ui.gitGraphFiltersByWorktree).toEqual({})
  })

  it('batches multiple worktree-keyed fields and scalars into a single UI update notification', () => {
    const { store, notifications } = createRealUIStore()
    store.updateUI({
      showDotfilesByWorktree: { 'wt-old': true },
      notificationsMutedByWorktree: { 'wt-old': true }
    })
    notifications.length = 0

    const batched = resolveBatchedUIUpdateWithWorktreeKeyedPatches(store.getUI(), {
      sidebarWidth: 340,
      showDotfilesByWorktree: { 'wt-new': true },
      notificationsMutedByWorktree: {}
    })
    store.updateUI(batched)

    expect(notifications).toHaveLength(1)
    expect(store.getUI().sidebarWidth).toBe(340)
    expect(store.getUI().showDotfilesByWorktree).toEqual({ 'wt-new': true })
    expect('wt-old' in (store.getUI().showDotfilesByWorktree ?? {})).toBe(false)
    expect(store.getUI().notificationsMutedByWorktree).toEqual({})
  })
})
