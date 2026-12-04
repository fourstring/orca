import { getRepoExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { isFolderRepo } from '../../../../shared/repository/repo-kind'
import type { LspWorkspaceTrustStoreView } from './lsp-workspace-trust-store-resolver'

const TRUST_SETTINGS_KEYS = new Set([
  'agentWorkspaceTrustEnabled',
  'floatingTerminalTrustedCwds',
  'workspaceDir',
  'nestWorkspaces'
])

const TRUST_STATE_DOMAINS = new Set([
  'repos',
  'projects',
  'projectGroups',
  'folderWorkspaces',
  'worktrees'
])

function recordCleanupIfFunction(cleanups: (() => void)[], candidate: unknown): void {
  if (typeof candidate === 'function') {
    cleanups.push(() => {
      candidate()
    })
  }
}

export function computeTrustStateFingerprint(store: LspWorkspaceTrustStoreView): string {
  const settings = store.getSettings()
  const repos = store
    .getRepos()
    .filter((repo) => !repo.orcadRetained)
    .map((repo) => [
      repo.id,
      repo.path,
      repo.worktreeBasePath ?? '',
      repo.agentWorkspaceTrust ?? '',
      isFolderRepo(repo) ? 1 : 0,
      getRepoExecutionHostId(repo)
    ])
  const groups = (store.getProjectGroups?.() ?? []).map((group) => [
    group.id,
    group.parentPath ?? '',
    getRepoExecutionHostId(group)
  ])
  const folders = (store.getFolderWorkspaces?.() ?? [])
    .filter((folder) => !folder.orcadRetained)
    .map((folder) => [
      folder.id,
      folder.folderPath,
      folder.projectGroupId,
      folder.connectionId ?? '',
      folder.executionHostId ?? ''
    ])
  const worktreeKeys = Object.keys(store.getAllWorktreeMeta?.() ?? {}).sort()
  return JSON.stringify([
    settings.agentWorkspaceTrustEnabled ?? true,
    settings.workspaceDir ?? '',
    settings.nestWorkspaces ?? true,
    settings.floatingTerminalTrustedCwds ?? [],
    repos,
    groups,
    folders,
    worktreeKeys,
    store.getUI?.()?.trustedOrcaHooks ?? null
  ])
}

export function subscribeOrcaStoreTrustInvalidation(
  store: LspWorkspaceTrustStoreView,
  onInvalidated: () => void
): () => void {
  const cleanups: (() => void)[] = []
  let lastTrustedHooks = store.getUI?.()?.trustedOrcaHooks
  let lastFingerprint = computeTrustStateFingerprint(store)
  const notifyIfTrustChanged = (): void => {
    lastTrustedHooks = store.getUI?.()?.trustedOrcaHooks
    const nextFingerprint = computeTrustStateFingerprint(store)
    if (nextFingerprint !== lastFingerprint) {
      lastFingerprint = nextFingerprint
      onInvalidated()
    }
  }
  recordCleanupIfFunction(
    cleanups,
    store.onSettingsChanged?.((updates) => {
      if (Object.keys(updates).some((key) => TRUST_SETTINGS_KEYS.has(key))) {
        notifyIfTrustChanged()
      }
    })
  )
  recordCleanupIfFunction(
    cleanups,
    store.onUIChanged?.((ui) => {
      if (ui?.trustedOrcaHooks !== lastTrustedHooks) {
        notifyIfTrustChanged()
      }
    })
  )
  recordCleanupIfFunction(
    cleanups,
    store.onStateWritten?.((domains) => {
      if (
        !domains ||
        domains.some((domain) => TRUST_STATE_DOMAINS.has(domain)) ||
        (!store.onSettingsChanged && domains.includes('settings')) ||
        (!store.onUIChanged && domains.includes('ui'))
      ) {
        notifyIfTrustChanged()
      }
    })
  )
  return () => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup()
    }
  }
}
