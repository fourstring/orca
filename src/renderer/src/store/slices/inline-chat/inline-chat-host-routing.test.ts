import { describe, expect, it } from 'vitest'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import type { WorktreeOperationRouteState } from '@/lib/workspace/ownership/worktree-operation-route'
import { resolveInlineChatMutationHost } from './inline-chat-slice-commit'
import { resolveInlineChatHostIdForFileOwner } from './inline-chat-store-keys'

describe('inline-chat host routing security boundary', () => {
  it('refuses direct-SSH and nested-SSH worktrees instead of collapsing to local or paired daemon', () => {
    const directSshWorktreeId = composeWorktreeId('repo-direct-ssh', '/srv/app')
    const nestedSshWorktreeId = composeWorktreeId('repo-nested-ssh', '/srv/nested')
    const nestedRepoSshWorktreeId = composeWorktreeId('repo-nested-repo', '/srv/nested-repo')
    const state: WorktreeOperationRouteState = {
      repos: [
        {
          id: 'repo-direct-ssh',
          path: '/srv/app',
          connectionId: 'prod-box',
          executionHostId: 'ssh:prod-box'
        },
        {
          id: 'repo-nested-ssh',
          path: '/srv/nested',
          executionHostId: 'runtime:env-1'
        },
        {
          id: 'repo-nested-repo',
          path: '/srv/nested-repo',
          connectionId: 'inner-box',
          executionHostId: 'runtime:env-1'
        }
      ],
      worktreesByRepo: {
        'repo-direct-ssh': [
          { id: directSshWorktreeId, repoId: 'repo-direct-ssh', hostId: 'ssh:prod-box' }
        ],
        'repo-nested-ssh': [
          {
            id: nestedSshWorktreeId,
            repoId: 'repo-nested-ssh',
            hostId: 'ssh:inner-box',
            runtimeOwnerEnvironmentId: 'env-1'
          }
        ],
        'repo-nested-repo': [
          {
            id: nestedRepoSshWorktreeId,
            repoId: 'repo-nested-repo',
            hostId: 'local',
            runtimeOwnerEnvironmentId: 'env-1'
          }
        ]
      }
    }

    expect(resolveInlineChatHostIdForFileOwner(state, directSshWorktreeId)).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, directSshWorktreeId, null)).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, nestedSshWorktreeId)).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, nestedSshWorktreeId, 'env-1')).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, nestedRepoSshWorktreeId)).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, nestedRepoSshWorktreeId, 'env-1')).toBeNull()
  })

  it('refuses unresolved-owner sentinels and ambiguous twin worktrees', () => {
    const twinWorktreeId = composeWorktreeId('repo-twin', '/code/twin')
    const state: WorktreeOperationRouteState = {
      repos: [
        { id: 'repo-twin', path: '/code/twin', executionHostId: 'local' },
        { id: 'repo-twin', path: '/code/twin', executionHostId: 'runtime:env-1' }
      ],
      worktreesByRepo: {
        'repo-twin': [
          { id: twinWorktreeId, repoId: 'repo-twin', hostId: 'local' },
          {
            id: twinWorktreeId,
            repoId: 'repo-twin',
            hostId: 'local',
            runtimeOwnerEnvironmentId: 'env-1'
          }
        ]
      }
    }

    expect(resolveInlineChatHostIdForFileOwner(state, twinWorktreeId)).toBeNull()
    expect(
      resolveInlineChatHostIdForFileOwner(state, twinWorktreeId, 'unresolved-owner')
    ).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, twinWorktreeId, '   ')).toBeNull()
  })

  it('routes local, managed WSL daemon, and paired remote orcad worktrees to canonical host IDs', () => {
    const localWorktreeId = composeWorktreeId('repo-local', 'C:\\code\\app')
    const wslWorktreeId = composeWorktreeId('repo-wsl', '/home/dev/app')
    const remoteWorktreeId = composeWorktreeId('repo-remote', '/home/orca/app')
    const state: WorktreeOperationRouteState = {
      repos: [
        { id: 'repo-local', path: 'C:\\code\\app', executionHostId: 'local' },
        { id: 'repo-wsl', path: '/home/dev/app', executionHostId: 'runtime:wsl%3AUbuntu' },
        { id: 'repo-remote', path: '/home/orca/app', executionHostId: 'runtime:env-1' }
      ],
      worktreesByRepo: {
        'repo-local': [{ id: localWorktreeId, repoId: 'repo-local', hostId: 'local' }],
        'repo-wsl': [
          {
            id: wslWorktreeId,
            repoId: 'repo-wsl',
            hostId: 'local',
            runtimeOwnerEnvironmentId: 'wsl:Ubuntu'
          }
        ],
        'repo-remote': [
          {
            id: remoteWorktreeId,
            repoId: 'repo-remote',
            hostId: 'local',
            runtimeOwnerEnvironmentId: 'env-1'
          }
        ]
      }
    }

    expect(resolveInlineChatHostIdForFileOwner(state, localWorktreeId)).toBe('local')
    expect(resolveInlineChatHostIdForFileOwner(state, localWorktreeId, null)).toBe('local')
    expect(resolveInlineChatHostIdForFileOwner(state, wslWorktreeId)).toBe('runtime:wsl%3AUbuntu')
    expect(resolveInlineChatHostIdForFileOwner(state, wslWorktreeId, 'wsl:Ubuntu')).toBe(
      'runtime:wsl%3AUbuntu'
    )
    expect(resolveInlineChatHostIdForFileOwner(state, remoteWorktreeId)).toBe('runtime:env-1')
    expect(resolveInlineChatHostIdForFileOwner(state, remoteWorktreeId, 'env-1')).toBe(
      'runtime:env-1'
    )
  })

  it('requires explicit routable host or null in mutation host resolution', () => {
    expect(resolveInlineChatMutationHost(null)).toBe('local')
    expect(resolveInlineChatMutationHost('local')).toBe('local')
    expect(resolveInlineChatMutationHost('runtime:wsl:Ubuntu')).toBe('runtime:wsl%3AUbuntu')
    expect(resolveInlineChatMutationHost('runtime:env-1')).toBe('runtime:env-1')
    expect(() => resolveInlineChatMutationHost('ssh:prod-box')).toThrow(/unavailable/i)
    expect(() => resolveInlineChatMutationHost('runtime:unresolved-owner')).toThrow(/unavailable/i)
  })
})
