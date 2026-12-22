import { afterEach, describe, expect, it } from 'vitest'
import { FILE_TASK_FOLDER_ROOT_RUNTIME_CAPABILITY } from '../../../../../shared/file-access/files-runtime-capabilities'
import {
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeCapability
} from '../../../../../shared/remote-runtime/protocol/protocol-version'
import type { RuntimeStatus } from '../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import {
  clearRuntimeCompatibilityCache,
  markRuntimeEnvironmentCompatible
} from '@/runtime/rpc/compatibility/runtime-compatibility-cache'
import { workspaceFileRoot } from './workspace-file-root'

function statusWithCapabilities(capabilities: readonly RuntimeCapability[]): RuntimeStatus {
  return {
    runtimeId: 'rt-1',
    rendererGraphEpoch: 1,
    graphStatus: 'ready',
    authoritativeWindowId: null,
    liveTabCount: 0,
    liveLeafCount: 0,
    runtimeProtocolVersion: RUNTIME_PROTOCOL_VERSION,
    minCompatibleRuntimeClientVersion: 2,
    capabilities: [...capabilities],
    hostPlatform: 'linux'
  }
}

describe('workspaceFileRoot', () => {
  afterEach(() => {
    clearRuntimeCompatibilityCache()
  })

  const baseWorktree = {
    path: '/workspaces/task-1/repo-a',
    taskFolderRoot: '/workspaces/task-1',
    taskFolderMembers: [
      {
        memberId: 'm1',
        displayName: 'repo-a',
        kind: 'git' as const,
        sourcePath: '/code/repo-a',
        checkoutPath: '/workspaces/task-1/repo-a',
        relativePath: 'repo-a'
      },
      {
        memberId: 'm2',
        displayName: 'repo-b',
        kind: 'git' as const,
        sourcePath: '/code/repo-b',
        checkoutPath: '/workspaces/task-1/repo-b',
        relativePath: 'repo-b'
      }
    ]
  }

  it('uses taskFolderRoot for local multi-repo workspaces', () => {
    expect(workspaceFileRoot({ ...baseWorktree, hostId: 'local' })).toBe('/workspaces/task-1')
  })

  it('uses taskFolderRoot on a paired remote host only when the host advertises files.task-folder-root.v1', () => {
    const remoteWorktree = {
      ...baseWorktree,
      hostId: 'runtime:env-1' as const,
      runtimeOwnerEnvironmentId: 'env-1'
    }

    expect(workspaceFileRoot(remoteWorktree)).toBe('/workspaces/task-1/repo-a')

    markRuntimeEnvironmentCompatible('env-1', statusWithCapabilities(['files.pathsExist']))
    expect(workspaceFileRoot(remoteWorktree)).toBe('/workspaces/task-1/repo-a')

    markRuntimeEnvironmentCompatible(
      'env-1',
      statusWithCapabilities([FILE_TASK_FOLDER_ROOT_RUNTIME_CAPABILITY])
    )
    expect(workspaceFileRoot(remoteWorktree)).toBe('/workspaces/task-1')

    expect(
      workspaceFileRoot({
        ...baseWorktree,
        hostId: 'runtime:env-1' as const
      })
    ).toBe('/workspaces/task-1')
  })

  it('falls back to worktree.path for SSH hosts or invalid taskFolderRoot membership', () => {
    markRuntimeEnvironmentCompatible(
      'env-1',
      statusWithCapabilities([FILE_TASK_FOLDER_ROOT_RUNTIME_CAPABILITY])
    )

    expect(
      workspaceFileRoot({
        ...baseWorktree,
        hostId: 'ssh:box' as const
      })
    ).toBe('/workspaces/task-1/repo-a')

    expect(
      workspaceFileRoot({
        ...baseWorktree,
        hostId: 'runtime:env-1' as const,
        taskFolderRoot: '/other/root'
      })
    ).toBe('/workspaces/task-1/repo-a')

    expect(
      workspaceFileRoot({
        ...baseWorktree,
        hostId: 'runtime:env-1' as const,
        taskFolderMembers: [baseWorktree.taskFolderMembers[1]]
      })
    ).toBe('/workspaces/task-1/repo-a')
  })
})
