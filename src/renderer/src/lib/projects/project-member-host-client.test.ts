import { describe, expect, it, vi } from 'vitest'
import {
  LOCAL_EXECUTION_HOST_ID,
  UNRESOLVED_OWNER_HOST_ID
} from '../../../../shared/execution-host/execution-host'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'

const { callRuntimeRpcMock } = vi.hoisted(() => ({
  callRuntimeRpcMock: vi.fn()
}))

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: callRuntimeRpcMock
}))

import {
  getRemoteMemberBrowseEnvironmentId,
  getRemoteMemberBrowserInitialPath,
  probeProjectMemberPathOnHost
} from './project-member-host-client'

describe('project-member-host-client', () => {
  it('resolves routable remote runtime environment IDs and excludes local, SSH, nested-SSH, and unresolved hosts', () => {
    expect(getRemoteMemberBrowseEnvironmentId({ executionHostId: 'runtime:env-1' })).toBe('env-1')
    expect(
      getRemoteMemberBrowseEnvironmentId({ executionHostId: LOCAL_EXECUTION_HOST_ID })
    ).toBeNull()
    expect(getRemoteMemberBrowseEnvironmentId({ executionHostId: 'ssh:box' })).toBeNull()
    expect(
      getRemoteMemberBrowseEnvironmentId({
        executionHostId: 'runtime:env-1',
        connectionId: 'nested-ssh'
      })
    ).toBeNull()
    expect(
      getRemoteMemberBrowseEnvironmentId({ executionHostId: UNRESOLVED_OWNER_HOST_ID })
    ).toBeNull()
  })

  it('starts remote browsing in the parent directory for Git repos and inside the folder for folder projects', () => {
    expect(getRemoteMemberBrowserInitialPath({ path: '/home/dev/code/api', kind: 'git' })).toBe(
      '/home/dev/code'
    )
    expect(getRemoteMemberBrowserInitialPath({ path: 'C:\\code\\api', kind: 'git' })).toBe(
      'C:\\code'
    )
    expect(getRemoteMemberBrowserInitialPath({ path: '/home/dev/workspace', kind: 'folder' })).toBe(
      '/home/dev/workspace'
    )
  })

  it('falls back to files.browseServerDir when an older remote server lacks project.probeMemberPath', async () => {
    callRuntimeRpcMock
      .mockRejectedValueOnce(
        new RuntimeRpcCallError({
          id: 'req-1',
          ok: false,
          error: { code: 'method_not_found', message: 'Unknown method' }
        })
      )
      .mockResolvedValueOnce({
        resolvedPath: '/home/dev/code/web',
        pathFlavor: 'posix',
        entries: [{ name: '.git', isDirectory: true, isSymlink: false }]
      })

    const probed = await probeProjectMemberPathOnHost('runtime:env-1', '/home/dev/code/web')
    expect(probed).toEqual({
      path: '/home/dev/code/web',
      displayName: 'web',
      kind: 'git'
    })
  })
})
