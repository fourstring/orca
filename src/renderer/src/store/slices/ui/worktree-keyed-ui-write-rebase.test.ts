import { describe, expect, it } from 'vitest'
import { createWebWindowsApi } from '../../../web/preload-api/web-windows-api'
import {
  capturePersistedUIWriteBaseline,
  diffPersistedUIWriteFields,
  diffWorktreeKeyedUIPreferencePatches,
  persistedUIWriteFieldsToWireUpdate
} from './persisted-ui-write-baseline'
import { createUIStore, makePersistedUI } from './ui-slice-test-harness'
import {
  noteWorktreeKeyedPatchInFlight,
  rebaseWorktreeKeyedRecord
} from './worktree-keyed-ui-write-rebase'

describe('worktree-keyed-ui-write-rebase', () => {
  it('preserves peer keys during 150ms debounce hydration and emits only local set without peer delete', () => {
    const store = createUIStore()
    store.getState().hydratePersistedUI(makePersistedUI({ showDotfilesByWorktree: {} }), 'startup')

    // Window 1 toggles wt-A while still inside the 150ms debounce (in-flight count is 0).
    store.setState({ showDotfilesByWorktree: { 'wt-A': false } })

    // Window 2 writes wt-B and Main broadcasts ui:stateChanged before Window 1 flushes.
    store
      .getState()
      .hydratePersistedUI(makePersistedUI({ showDotfilesByWorktree: { 'wt-B': false } }), 'sync')

    const state = store.getState()
    expect(state.showDotfilesByWorktree).toEqual({ 'wt-A': false, 'wt-B': false })
    expect(state.persistedUIWriteBaseline?.showDotfilesByWorktree).toEqual({ 'wt-B': false })

    const diff = diffPersistedUIWriteFields(
      capturePersistedUIWriteBaseline(state),
      state.persistedUIWriteBaseline!
    )
    expect(diffWorktreeKeyedUIPreferencePatches(diff, state.persistedUIWriteBaseline!)).toEqual([
      { field: 'showDotfilesByWorktree', set: { 'wt-A': false } }
    ])
  })

  it('rebases all four worktree-keyed maps per key across local deletions and peer additions', () => {
    const store = createUIStore()
    store.getState().hydratePersistedUI(
      makePersistedUI({
        gitGraphFiltersByWorktree: { 'wt-keep': 'all', 'wt-del': 'head' },
        explorerDisplayRootByWorktree: { 'wt-keep': '/a' },
        notificationsMutedByWorktree: { 'wt-keep': true }
      }),
      'startup'
    )

    store.setState({
      gitGraphFiltersByWorktree: { 'wt-keep': 'all', 'wt-local': ['refs/heads/main'] },
      explorerDisplayRootByWorktree: { 'wt-keep': '/a', 'wt-local': '/local' },
      notificationsMutedByWorktree: {}
    })

    store.getState().hydratePersistedUI(
      makePersistedUI({
        gitGraphFiltersByWorktree: { 'wt-keep': 'head', 'wt-del': 'head', 'wt-peer': 'all' },
        explorerDisplayRootByWorktree: { 'wt-keep': '/a', 'wt-peer': '/peer' },
        notificationsMutedByWorktree: { 'wt-keep': true, 'wt-peer': true }
      }),
      'sync'
    )

    const state = store.getState()
    expect(state.gitGraphFiltersByWorktree).toEqual({
      'wt-keep': 'head',
      'wt-peer': 'all',
      'wt-local': ['refs/heads/main']
    })
    expect('wt-del' in (state.gitGraphFiltersByWorktree ?? {})).toBe(false)
    expect(state.explorerDisplayRootByWorktree).toEqual({
      'wt-keep': '/a',
      'wt-peer': '/peer',
      'wt-local': '/local'
    })
    expect(state.notificationsMutedByWorktree).toEqual({ 'wt-peer': true })
    expect('wt-keep' in state.notificationsMutedByWorktree).toBe(false)

    const diff = diffPersistedUIWriteFields(
      capturePersistedUIWriteBaseline(state),
      state.persistedUIWriteBaseline!
    )
    expect(diffWorktreeKeyedUIPreferencePatches(diff, state.persistedUIWriteBaseline!)).toEqual([
      {
        field: 'gitGraphFiltersByWorktree',
        set: { 'wt-local': ['refs/heads/main'] },
        delete: ['wt-del']
      },
      { field: 'explorerDisplayRootByWorktree', set: { 'wt-local': '/local' } },
      { field: 'notificationsMutedByWorktree', delete: ['wt-keep'] }
    ])
  })

  it('keeps an in-flight flip-back to baseline and survives unbroadcast baseline movement', () => {
    const store = createUIStore()
    store
      .getState()
      .hydratePersistedUI(makePersistedUI({ showDotfilesByWorktree: { 'wt-A': true } }), 'startup')

    // Window 1 deletes wt-A and sends the delete patch, then flips wt-A back to true in flight.
    store.setState({ showDotfilesByWorktree: {} })
    store.getState().notePersistedUIWriteStarted(['showDotfilesByWorktree'])
    const release = noteWorktreeKeyedPatchInFlight([
      { field: 'showDotfilesByWorktree', delete: ['wt-A'] }
    ])
    store.setState({ showDotfilesByWorktree: { 'wt-A': true } })

    // Earlier delete broadcast arrives while the key is held in flight.
    store.getState().hydratePersistedUI(makePersistedUI({ showDotfilesByWorktree: {} }), 'sync')
    expect(store.getState().showDotfilesByWorktree).toEqual({ 'wt-A': true })
    expect(store.getState().persistedUIWriteBaseline?.showDotfilesByWorktree).toEqual({})

    release()
    store.getState().notePersistedUIWriteSettled(['showDotfilesByWorktree'], null)
    // Local wt-A stays intact when an unbroadcast peer update advances baseline without wt-A.
    store
      .getState()
      .hydratePersistedUI(makePersistedUI({ showDotfilesByWorktree: { 'wt-B': true } }), 'sync')
    expect(store.getState().showDotfilesByWorktree).toEqual({ 'wt-A': true, 'wt-B': true })
  })

  it('returns the incoming record identity when nothing local differs', () => {
    const incoming = { 'wt-A': true }
    expect(
      rebaseWorktreeKeyedRecord(
        { 'wt-A': true, 'wt-B': false },
        { 'wt-A': true, 'wt-B': false },
        incoming
      )
    ).toBe(incoming)
  })

  it('excludes worktree-keyed maps from desktop ui.set updates but includes them on web', () => {
    const fields = {
      sidebarWidth: 320,
      showDotfilesByWorktree: { 'wt-A': true },
      notificationsMutedByWorktree: { 'wt-B': true }
    }
    expect(persistedUIWriteFieldsToWireUpdate(fields)).toEqual({ sidebarWidth: 320 })
    expect(persistedUIWriteFieldsToWireUpdate(fields, { includeWorktreeKeyed: true })).toEqual({
      sidebarWidth: 320,
      showDotfilesByWorktree: { 'wt-A': true },
      notificationsMutedByWorktree: { 'wt-B': true }
    })
  })

  it('propagates web setWithAck rejections through web patchWorktreeKeyedPrefs', async () => {
    const webWindowsApi = createWebWindowsApi({
      getUiApi: () => ({
        get: async () => makePersistedUI({ explorerDisplayRootByWorktree: {} }),
        set: async () => undefined,
        setWithAck: async () => {
          throw new Error('Explorer root preference is pending host support')
        }
      })
    })
    await expect(
      webWindowsApi.patchWorktreeKeyedPrefs({
        field: 'explorerDisplayRootByWorktree',
        set: { 'wt-A': '/src' }
      })
    ).rejects.toThrow('Explorer root preference is pending host support')
  })
})
