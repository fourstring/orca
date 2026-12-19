import {
  LOCAL_EXECUTION_HOST_ID,
  normalizeExecutionHostId,
  type ExecutionHostId
} from '../../shared/execution-host/execution-host'
import { isFolderRepo } from '../../shared/repository/repo-kind'
import type { Repo } from '../../shared/repository/repo-types'
import { parseWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { isFloatingWorkspaceSelector } from '../../shared/workspace/identity/floating-workspace-worktree'
import { worktreeIdentityKey } from '../../shared/worktree/id'
import { worktreeMetaIdentityKey } from '../../shared/worktree/identity'
import {
  requireLocalRuntimeFileRoute,
  type ResolvedRuntimeFileTarget
} from '../runtime/files/file-target'
import { resolveWorktreeHostRouting } from '../runtime/workspaces/catalog/worktree-launch-host-repo'
import type { ProjectRuntimeResolutionStore } from '../workspaces/execution-host/local-project-runtime-resolution'
import { getLocalProjectWorktreeGitOptions } from '../workspaces/execution-host/project-runtime-git-options'
import {
  normalizeInlineChatIdentityPath,
  type InlineChatGitRepoIdentity,
  type InlineChatWorkspaceKind
} from './inline-chat-repo-identity'
import type { WorktreeBaseRefResolver } from './inline-chat-trunk-worktree-guard'

export type InlineChatWorktreeStoreView = ProjectRuntimeResolutionStore & {
  getRepos: () => Repo[]
  getRepo: (id: string) => Repo | undefined
}

export type InlineChatWorktreeRuntimeHost = {
  resolveRuntimeFileTarget: (selector: string) => Promise<ResolvedRuntimeFileTarget>
  requireStore: () => InlineChatWorktreeStoreView
}

export type ResolvedInlineChatWorktreeContext = {
  workspaceId: string
  workspaceRoot: string
  workspaceKind: InlineChatWorkspaceKind
  executionHostId: ExecutionHostId
  worktreeIdentityKey: string
  worktreeBaseRef: string | null
  wslDistro?: string
}

const WT2_PREFIX = 'wt2:'

/** Extract the execution host encoded in a persistent `wt2:<host>:<instance>` key, or null if absent/malformed. */
export function parseWorktreeIdentityExecutionHostId(identityKey: string): ExecutionHostId | null {
  if (!identityKey.startsWith(WT2_PREFIX)) {
    return null
  }
  const rest = identityKey.slice(WT2_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep <= 0 || sep === rest.length - 1 || rest.includes(':', sep + 1)) {
    return null
  }
  try {
    const decoded = decodeURIComponent(rest.slice(0, sep))
    return decoded.length > 0 ? normalizeExecutionHostId(decoded) : null
  } catch {
    return null
  }
}

/**
 * True only when a thread belongs to the current local execution host (never another `runtime:*` or `ssh:*` host).
 * Fails closed on malformed `wt2:` keys so cross-host threads are never pruned during local reconciliation.
 */
export function isInlineChatThreadOwnedByLocalHost(
  originWorktreeIdentityKey: string,
  recordExecutionHostId?: string | null
): boolean {
  if (recordExecutionHostId !== undefined && recordExecutionHostId !== null) {
    return normalizeExecutionHostId(recordExecutionHostId) === LOCAL_EXECUTION_HOST_ID
  }
  if (originWorktreeIdentityKey.startsWith(WT2_PREFIX)) {
    return (
      parseWorktreeIdentityExecutionHostId(originWorktreeIdentityKey) === LOCAL_EXECUTION_HOST_ID
    )
  }
  return true
}

function resolveWorktreeWorkspaceKind(
  selector: string,
  worktreeId: string,
  repo: Repo | undefined
): InlineChatWorkspaceKind {
  if (
    isFloatingWorkspaceSelector(selector) ||
    parseWorkspaceKey(worktreeId)?.type === 'folder' ||
    (repo !== undefined && isFolderRepo(repo))
  ) {
    return 'folder'
  }
  return 'git'
}

/** Resolve a worktree selector into local execution context, enforcing local host ownership and WSL Git routing. */
export async function resolveInlineChatWorktreeContext(
  runtime: InlineChatWorktreeRuntimeHost,
  worktreeSelector: string
): Promise<ResolvedInlineChatWorktreeContext> {
  const target = await runtime.resolveRuntimeFileTarget(worktreeSelector)
  // Reject non-local targets (ssh:* or runtime:wsl:*) rather than reading local filesystem or DB on the wrong host.
  requireLocalRuntimeFileRoute(target)

  const store = runtime.requireStore()
  const { worktree, executionHostId } = target
  const routing = resolveWorktreeHostRouting(store.getRepos(), worktree)
  const repo = (routing.kind === 'resolved' ? routing.repo : null) ?? store.getRepo(worktree.repoId)
  const workspaceKind = resolveWorktreeWorkspaceKind(worktreeSelector, worktree.id, repo)
  const persistentIdentity =
    worktree.identity?.key ??
    worktreeMetaIdentityKey(worktree.id, worktree) ??
    worktreeIdentityKey(worktree.id)
  const localGitOptions =
    repo && executionHostId === LOCAL_EXECUTION_HOST_ID && workspaceKind === 'git'
      ? getLocalProjectWorktreeGitOptions(store, repo)
      : {}

  return {
    workspaceId: worktree.id,
    workspaceRoot: worktree.path,
    workspaceKind,
    executionHostId,
    worktreeIdentityKey: persistentIdentity,
    worktreeBaseRef: repo?.worktreeBaseRef?.trim() ? repo.worktreeBaseRef.trim() : null,
    ...(localGitOptions.wslDistro ? { wslDistro: localGitOptions.wslDistro } : {})
  }
}

/**
 * Supply `Repo.worktreeBaseRef` for trunk keep-alive ONLY when the resolved Git repository matches
 * the workspace itself (never leaking a superproject's configured base ref into a nested submodule).
 */
export function createInlineChatWorktreeBaseRefResolver(
  worktreeContext: Pick<ResolvedInlineChatWorktreeContext, 'workspaceRoot' | 'worktreeBaseRef'>,
  platform: NodeJS.Platform = process.platform
): WorktreeBaseRefResolver {
  return async (repoIdentity: InlineChatGitRepoIdentity): Promise<string | null> => {
    if (!worktreeContext.worktreeBaseRef) {
      return null
    }
    const [normalizedWorkspace, normalizedRepoRoot] = await Promise.all([
      normalizeInlineChatIdentityPath(worktreeContext.workspaceRoot, {
        platform,
        wslDistro: repoIdentity.wslDistro
      }),
      normalizeInlineChatIdentityPath(repoIdentity.repoRoot, {
        platform,
        wslDistro: repoIdentity.wslDistro
      })
    ])
    return normalizedWorkspace === normalizedRepoRoot ? worktreeContext.worktreeBaseRef : null
  }
}
