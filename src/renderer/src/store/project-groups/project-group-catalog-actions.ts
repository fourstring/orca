import type { StateCreator } from 'zustand'
import {
  projectGroupHookTrustHost,
  projectGroupHookTrustKey
} from '../../../../shared/workspace-setup/hooks/workspace-hook-owner'
import { catalogOwnsHost } from './project-group-owner-routing'
import type { AppState } from '../types'
import { runtimeTargetForOwnerEnvironment } from '../../runtime/rpc/targets/runtime-client-target'
import type { FetchedProjectGroupCatalog } from './project-group-catalog'
import type { HostCatalogFence } from '../host-catalog/host-catalog-fence'
import type { RepoSlice } from '../repos/repo-state'
import { arrayElementsUnchanged } from '../../lib/catalog-reconciliation/catalog-identity'
import {
  beginTrackedHostCatalogRead,
  claimHostCatalogFence,
  isHostCatalogFenceCurrent,
  loadRuntimeHostCatalogs
} from '../host-catalog/host-catalog-fence'
import {
  fetchProjectGroupCatalogForTarget,
  mergeFetchedProjectGroupCatalog
} from './project-group-catalog'

export function createProjectGroupCatalogActions(
  set: Parameters<StateCreator<AppState>>[0],
  get: Parameters<StateCreator<AppState>>[1]
): Pick<RepoSlice, 'fetchProjectGroups' | 'fetchProjectGroupsForAllHosts'> {
  const applyCatalog = (catalog: FetchedProjectGroupCatalog, fence: HostCatalogFence): boolean => {
    if (!isHostCatalogFenceCurrent(get, fence)) {
      return false
    }
    let applied = false
    set((s) => {
      if (!isHostCatalogFenceCurrent(get, fence)) {
        return s
      }
      applied = true
      const { projectGroups } = mergeFetchedProjectGroupCatalog(catalog, s.projectGroups)
      const validHookOwners = new Set(
        projectGroups.filter((group) => group.parentPath).map(projectGroupHookTrustKey)
      )
      const retiredKeys = Object.keys(s.trustedOrcaHooks).filter((key) => {
        const host = projectGroupHookTrustHost(key)
        return host && catalogOwnsHost(catalog.hostId, host) && !validHookOwners.has(key)
      })
      if (arrayElementsUnchanged(projectGroups, s.projectGroups) && retiredKeys.length === 0) {
        return s
      }
      const trustedOrcaHooks = { ...s.trustedOrcaHooks }
      for (const key of retiredKeys) {
        delete trustedOrcaHooks[key]
      }
      return {
        projectGroups,
        trustedOrcaHooks,
        folderWorkspacePathStatuses: {}
      }
    })
    return applied
  }

  const readCatalog = async (
    target: Parameters<typeof fetchProjectGroupCatalogForTarget>[0],
    fence: HostCatalogFence
  ): Promise<void> => {
    const read = beginTrackedHostCatalogRead(get, fence)
    let applied = false
    let newerLanded: Promise<boolean> | null = null
    try {
      applied = applyCatalog(await fetchProjectGroupCatalogForTarget(target), fence)
    } finally {
      newerLanded = read.complete(applied)
    }
    if (!applied && newerLanded) {
      await newerLanded
    }
  }

  return {
    fetchProjectGroups: async (options) => {
      try {
        const target = runtimeTargetForOwnerEnvironment(options.runtimeEnvironmentId)
        const fence = claimHostCatalogFence(get, 'project-groups', target)
        await readCatalog(target, fence)
      } catch (err) {
        console.error('Failed to fetch project groups:', err)
        if (options.throwOnError) {
          throw err
        }
      }
    },

    // Why: startup renders an all-host sidebar; replacing groups with only the active host leaves other hosts' repos visible but ungrouped.
    fetchProjectGroupsForAllHosts: async (options) => {
      try {
        const target = { kind: 'local' as const }
        const fence = claimHostCatalogFence(get, 'project-groups', target)
        await readCatalog(target, fence)
      } catch (err) {
        console.error('Failed to fetch local project groups for all-host load:', err)
      }
      if (options?.remoteHosts === 'skip') {
        return
      }
      await loadRuntimeHostCatalogs(get, 'project-groups', async (target, fence) => {
        try {
          await readCatalog(target, fence)
        } catch (err) {
          console.warn(
            `Skipped project groups for runtime environment ${target.environmentId}:`,
            err
          )
        }
      })
    }
  }
}
