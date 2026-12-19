import { describe, expect, it } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import type { Repo } from '../../../shared/repository/repo-types'
import type { WorktreeMeta } from '../../../shared/worktree/meta-types'
import { partialRuntimeStore } from '../../runtime/construction/test-context/runtime-store-partial-fixture'
import { selectScannedWorkspaceCleanupWorktrees } from './workspace-cleanup-bot-usage-limit'
import {
  createWorkspaceCleanupCheckoutIndex,
  matchWorkspaceCleanupWorktreesToTargets,
  workspaceCleanupCheckoutAliasKey
} from './workspace-cleanup-checkout-identity'

const NOW = 1_800_000_000_000

describe('workspace cleanup checkout identity matching', () => {
  it('matches targeted cleanup checkouts byte-exact on Linux/SSH/WSL tails while supporting unique Windows drive aliases and rejecting ambiguity', () => {
    const linuxRepo: Repo = {
      id: 'repo-1',
      path: '/tmp/repo',
      displayName: 'app',
      badgeColor: '#000',
      addedAt: 0
    }
    const nfcPath = '/tmp/\u00e9'
    const nfdPath = '/tmp/e\u0301'
    const nfcId = `${linuxRepo.id}::${nfcPath}`
    const nfdId = `${linuxRepo.id}::${nfdPath}`
    const mkWt = (path: string, branch: string) => ({
      path,
      head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      branch,
      isBare: false,
      isMainWorktree: false
    })
    const linuxStore = partialRuntimeStore({ getRepos: () => [linuxRepo], getSettings: () => ({}) })

    const bothLinux = selectScannedWorkspaceCleanupWorktrees({
      store: linuxStore,
      repo: linuxRepo,
      hostId: LOCAL_EXECUTION_HOST_ID,
      repoOwnerCount: 1,
      repoIsFolder: false,
      includeAllWorkspaces: false,
      scannedAt: NOW,
      platform: 'linux',
      gitWorktrees: [
        { gitWorktree: mkWt(nfcPath, 'refs/heads/nfc'), worktreeId: nfcId },
        { gitWorktree: mkWt(nfdPath, 'refs/heads/nfd'), worktreeId: nfdId }
      ],
      targetWorktreeIds: new Set([nfcId])
    })
    expect(bothLinux.candidateWorktrees.map((wt) => wt.id)).toEqual([nfcId])

    // Only NFD present on Linux or SSH (even from a macOS client): NFC target must NOT match NFD.
    for (const [hostId, platform] of [
      [LOCAL_EXECUTION_HOST_ID, 'linux'],
      ['ssh:linux-box', 'darwin']
    ] as const) {
      const onlyNfd = selectScannedWorkspaceCleanupWorktrees({
        store: linuxStore,
        repo: linuxRepo,
        hostId,
        repoOwnerCount: 1,
        repoIsFolder: false,
        includeAllWorkspaces: false,
        scannedAt: NOW,
        platform,
        gitWorktrees: [{ gitWorktree: mkWt(nfdPath, 'refs/heads/nfd'), worktreeId: nfdId }],
        targetWorktreeIds: new Set([nfcId])
      })
      expect(onlyNfd.candidateWorktrees).toEqual([])
    }

    // Windows slash/case alias matches uniquely, joins target metadata, and rejects ambiguous 2-row aliases.
    const winRepo: Repo = { ...linuxRepo, path: 'C:\\Repo' }
    const winMeta: WorktreeMeta = {
      displayName: 'Matched Meta',
      comment: 'win-alias',
      linkedIssue: null,
      linkedPR: null,
      linkedLinearIssue: null,
      isArchived: false,
      isUnread: false,
      isPinned: false,
      sortOrder: 0,
      lastActivityAt: 0
    }
    const winStore = partialRuntimeStore({
      getRepos: () => [winRepo],
      getSettings: () => ({}),
      getWorktreeMeta: (id: string) => (id === 'repo-1::c:\\repo\\x' ? winMeta : undefined)
    })
    const winMatch = selectScannedWorkspaceCleanupWorktrees({
      store: winStore,
      repo: winRepo,
      hostId: LOCAL_EXECUTION_HOST_ID,
      repoOwnerCount: 1,
      repoIsFolder: false,
      includeAllWorkspaces: false,
      scannedAt: NOW,
      platform: 'win32',
      gitWorktrees: [
        { gitWorktree: mkWt('C:/Repo/X', 'refs/heads/win'), worktreeId: 'repo-1::C:/Repo/X' }
      ],
      targetWorktreeIds: new Set(['repo-1::c:\\repo\\x'])
    })
    expect(winMatch.candidateWorktrees.map((wt) => wt.id)).toEqual(['repo-1::C:/Repo/X'])
    expect(winMatch.candidateWorktrees[0]?.displayName).toBe('Matched Meta')

    expect([
      ...matchWorkspaceCleanupWorktreesToTargets(
        ['repo-1::C:/Repo/X', 'repo-1::C:\\Repo\\X'],
        new Set(['repo-1::c:\\repo\\x']),
        { hostId: LOCAL_EXECUTION_HOST_ID, platform: 'win32' }
      ).entries()
    ]).toEqual([])
    const idx = createWorkspaceCleanupCheckoutIndex(
      [
        { id: 'repo-1::C:/Repo/X', value: 'slash' },
        { id: 'repo-1::C:\\Repo\\X', value: 'backslash' }
      ],
      { hostId: LOCAL_EXECUTION_HOST_ID, platform: 'win32' }
    )
    expect(idx.getUnique('repo-1::C:/Repo/X')).toBe('slash')
    expect(idx.lookup('repo-1::c:\\repo\\x')).toEqual({ kind: 'ambiguous' })

    const opts = { hostId: LOCAL_EXECUTION_HOST_ID, platform: 'win32' } as const
    expect(
      workspaceCleanupCheckoutAliasKey('repo-1::\\\\wsl.localhost\\Ubuntu\\home\\wt', opts)
    ).toBe(workspaceCleanupCheckoutAliasKey('repo-1::\\\\wsl$\\ubuntu\\home\\wt', opts))
    expect(
      workspaceCleanupCheckoutAliasKey('repo-1::\\\\wsl.localhost\\Ubuntu\\home\\wt', opts)
    ).not.toBe(
      workspaceCleanupCheckoutAliasKey('repo-1::\\\\wsl.localhost\\Ubuntu\\home\\Wt', opts)
    )
    expect(
      workspaceCleanupCheckoutAliasKey('repo-1::\\\\wsl.localhost\\Ubuntu\\home\\\u00e9', opts)
    ).not.toBe(
      workspaceCleanupCheckoutAliasKey('repo-1::\\\\wsl.localhost\\Ubuntu\\home\\e\u0301', opts)
    )
    expect(
      workspaceCleanupCheckoutAliasKey('repo-1::\\\\wsl.localhost\\Ubuntu\\home\\wt', opts)
    ).not.toBe(
      workspaceCleanupCheckoutAliasKey('repo-1::\\\\wsl.localhost\\Debian\\home\\wt', opts)
    )
    expect(workspaceCleanupCheckoutAliasKey('repo-1::C:\\Repo\\X::workspace:a', opts)).not.toBe(
      workspaceCleanupCheckoutAliasKey('repo-1::C:\\Repo\\X::workspace:b', opts)
    )
  })
})
