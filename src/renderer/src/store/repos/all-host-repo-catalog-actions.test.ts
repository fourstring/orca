// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { Repo } from '../../../../shared/repository/repo-types'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { useAppStore } from '@/store'
import type { FetchedRepoCatalog } from './repo-catalog-merge'
import type * as RepoCatalogMergeModule from './repo-catalog-merge'
import type * as WorktreeVisibilitySettingsModule from '../slices/settings/worktree-visibility-owner-settings'

const { fetchRepoCatalogForTargetMock, readRuntimeWorktreeVisibilitySnapshotMock } = vi.hoisted(
  () => ({
    fetchRepoCatalogForTargetMock: vi.fn(),
    readRuntimeWorktreeVisibilitySnapshotMock: vi.fn()
  })
)

vi.mock('./repo-catalog-merge', async (importOriginal) => {
  const actual = await importOriginal<typeof RepoCatalogMergeModule>()
  return {
    ...actual,
    fetchRepoCatalogForTarget: (...args: unknown[]) => fetchRepoCatalogForTargetMock(...args)
  }
})

vi.mock('../slices/settings/worktree-visibility-owner-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof WorktreeVisibilitySettingsModule>()
  return {
    ...actual,
    readRuntimeWorktreeVisibilitySnapshot: (...args: unknown[]) =>
      readRuntimeWorktreeVisibilitySnapshotMock(...args)
  }
})

const ENV_ID = 'env-remote'
const REMOTE_HOST: ExecutionHostId = `runtime:${ENV_ID}`

function makeRepo(id: string, hostId: ExecutionHostId): Repo {
  return {
    id,
    path: `/srv/${id}`,
    displayName: id,
    badgeColor: '#3b82f6',
    addedAt: 1,
    kind: 'git',
    executionHostId: hostId
  }
}

function makeCatalog(hostId: ExecutionHostId, repos: Repo[]): FetchedRepoCatalog {
  return {
    hostId,
    repos,
    reposAtRequest: [],
    projectHostSetupCompatibility: {
      projects: [],
      setups: []
    }
  }
}

describe('all-host repo catalog fence handoff invariants', () => {
  beforeEach(() => {
    fetchRepoCatalogForTargetMock.mockReset()
    readRuntimeWorktreeVisibilitySnapshotMock.mockReset()
    readRuntimeWorktreeVisibilitySnapshotMock.mockResolvedValue({
      defaults: undefined,
      sourceDefaultsSupported: false
    })
    vi.stubGlobal('window', {
      api: {
        runtimeEnvironments: {
          list: async () => [{ id: ENV_ID }],
          listRelayedWslHosts: async () => []
        }
      }
    })
    useAppStore.setState({
      repos: [],
      projects: [],
      projectHostSetups: [],
      repoCatalogByHost: {},
      removedRuntimeEnvironmentIds: new Set(),
      pendingSshRepoReadoptions: [],
      wslMovedProjects: [],
      manualRepoOrder: [],
      activeRepoId: null,
      filterRepoIds: [],
      setupScriptPromptDismissedRepoIds: [],
      trustedOrcaHooks: {}
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('awaits a superseding per-host repo fetch and still runs and awaits onHostLoaded before settling', async () => {
    const remoteCalls: ReturnType<typeof Promise.withResolvers<FetchedRepoCatalog>>[] = []
    fetchRepoCatalogForTargetMock.mockImplementation((target: RuntimeClientTarget) => {
      if (target.kind === 'local') {
        return Promise.resolve(makeCatalog('local', []))
      }
      const deferred = Promise.withResolvers<FetchedRepoCatalog>()
      remoteCalls.push(deferred)
      return deferred.promise
    })

    const onHostLoadedWorktreeGate = Promise.withResolvers<void>()
    const onHostLoadedEvents: { hostId: ExecutionHostId; repoIds: string[] }[] = []
    let allHostSettled = false
    try {
      const allHostPromise = useAppStore
        .getState()
        .fetchReposForAllHosts({
          onHostLoaded: async (hostId) => {
            onHostLoadedEvents.push({
              hostId,
              repoIds: useAppStore.getState().repos.map((repo) => repo.id)
            })
            if (hostId === REMOTE_HOST) {
              await onHostLoadedWorktreeGate.promise
            }
          }
        })
        .then(() => {
          allHostSettled = true
        })

      await vi.waitFor(() => expect(remoteCalls).toHaveLength(1))

      // Concurrent runtime-sidebar refresh claims a newer fence for the same remote host while all-host is in flight.
      const perHostPromise = useAppStore.getState().fetchRuntimeEnvironmentRepos(ENV_ID)
      await vi.waitFor(() => expect(remoteCalls).toHaveLength(2))

      // Older all-host read resolves first and is fenced out; it must wait for the newer read rather than settling early.
      remoteCalls[0].resolve(makeCatalog(REMOTE_HOST, [makeRepo('stale-repo', REMOTE_HOST)]))
      for (let turn = 0; turn < 30; turn += 1) {
        await Promise.resolve()
      }
      expect(allHostSettled).toBe(false)
      expect(onHostLoadedEvents.map((e) => e.hostId)).toEqual(['local'])

      // Newer per-host read lands fresh repos; all-host must now run onHostLoaded with those repos and await its completion.
      remoteCalls[1].resolve(makeCatalog(REMOTE_HOST, [makeRepo('fresh-repo', REMOTE_HOST)]))
      await perHostPromise
      await vi.waitFor(() =>
        expect(onHostLoadedEvents).toContainEqual({
          hostId: REMOTE_HOST,
          repoIds: ['fresh-repo']
        })
      )
      expect(allHostSettled).toBe(false)

      onHostLoadedWorktreeGate.resolve()
      await allHostPromise
      expect(allHostSettled).toBe(true)
    } finally {
      onHostLoadedWorktreeGate.resolve()
      for (const call of remoteCalls) {
        call.resolve(makeCatalog(REMOTE_HOST, []))
      }
    }
  })

  it('settles cleanly without running onHostLoaded when the superseding per-host fetch fails or the host identity changes', async () => {
    const remoteCalls: ReturnType<typeof Promise.withResolvers<FetchedRepoCatalog>>[] = []
    fetchRepoCatalogForTargetMock.mockImplementation((target: RuntimeClientTarget) => {
      if (target.kind === 'local') {
        return Promise.resolve(makeCatalog('local', []))
      }
      const deferred = Promise.withResolvers<FetchedRepoCatalog>()
      remoteCalls.push(deferred)
      return deferred.promise
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const loadedHosts: ExecutionHostId[] = []
    const allHostFailed = useAppStore.getState().fetchReposForAllHosts({
      onHostLoaded: async (hostId) => {
        loadedHosts.push(hostId)
      }
    })
    await vi.waitFor(() => expect(remoteCalls).toHaveLength(1))

    const perHostFailed = useAppStore.getState().fetchRuntimeEnvironmentRepos(ENV_ID)
    await vi.waitFor(() => expect(remoteCalls).toHaveLength(2))

    remoteCalls[0].resolve(makeCatalog(REMOTE_HOST, [makeRepo('stale-repo', REMOTE_HOST)]))
    remoteCalls[1].reject(new Error('offline'))
    await Promise.all([allHostFailed, perHostFailed])
    expect(loadedHosts).toEqual(['local'])

    // Host identity change while superseded must also settle without invoking onHostLoaded.
    remoteCalls.length = 0
    loadedHosts.length = 0
    const allHostStale = useAppStore.getState().fetchReposForAllHosts({
      onHostLoaded: async (hostId) => {
        loadedHosts.push(hostId)
      }
    })
    await vi.waitFor(() => expect(remoteCalls).toHaveLength(1))
    const perHostStale = useAppStore.getState().fetchRuntimeEnvironmentRepos(ENV_ID)
    await vi.waitFor(() => expect(remoteCalls).toHaveLength(2))
    useAppStore.getState().markEnvironmentSshStateStale(ENV_ID)
    remoteCalls[0].resolve(makeCatalog(REMOTE_HOST, [makeRepo('stale-repo', REMOTE_HOST)]))
    remoteCalls[1].resolve(makeCatalog(REMOTE_HOST, [makeRepo('newer-repo', REMOTE_HOST)]))
    await Promise.all([allHostStale, perHostStale])
    expect(loadedHosts).toEqual(['local'])
  })
})
