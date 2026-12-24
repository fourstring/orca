// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store/index'
import { provideServerLayoutApplyRoutes } from '@/runtime/workspace-layout/server/server-layout-apply-routes'
import { resolveExplicitOpenFileDirect } from '@/components/link-actions/explicit-open-file-direct'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import type { Worktree } from '../../../../../../shared/worktree/types'
import {
  buildFileExplorerNodeExplicitOpenSource,
  buildFileExplorerSearchResultExplicitOpenSource
} from './file-explorer-open-in-window'
import type { TreeNode } from '../tree/file-explorer-types'

const statUserOpenedPathMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/files/access/user-opened-local-path', () => ({
  statUserOpenedPath: statUserOpenedPathMock
}))

const initialStoreState = useAppStore.getState()
const originalApi = window.api
const cleanups: (() => void)[] = []

function installDesktopOwnershipApi(): void {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      ...originalApi,
      ownership: {
        ...originalApi?.ownership,
        listExplicitOpenFileWindows: vi.fn(),
        openFileInWindow: vi.fn()
      }
    }
  })
}

function makeWorktree(
  overrides: Partial<Worktree> & Pick<Worktree, 'id' | 'repoId' | 'path'>
): Worktree {
  return {
    head: 'HEAD',
    branch: 'main',
    isBare: false,
    isMainWorktree: true,
    displayName: 'main',
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0,
    ...overrides
  }
}

function seedLocalWorktree(worktreeId = 'repo-1::/repo', path = '/repo'): void {
  const repo: Repo = {
    id: 'repo-1',
    path,
    displayName: 'repo',
    badgeColor: '#000',
    addedAt: 0
  }
  useAppStore.setState({
    repos: [repo],
    worktreesByRepo: {
      'repo-1': [makeWorktree({ id: worktreeId, repoId: 'repo-1', path })]
    }
  })
}

function seedRuntimeWorktree(
  worktreeId = 'repo-r::/remote/repo',
  envId = 'env-1',
  path = '/remote/repo'
): void {
  const repo: Repo = {
    id: 'repo-r',
    path,
    displayName: 'remote',
    badgeColor: '#000',
    addedAt: 0,
    executionHostId: `runtime:${envId}`
  }
  useAppStore.setState({
    repos: [repo],
    worktreesByRepo: {
      'repo-r': [
        makeWorktree({
          id: worktreeId,
          repoId: 'repo-r',
          path,
          runtimeOwnerEnvironmentId: envId,
          hostId: `runtime:${envId}`
        })
      ]
    }
  })
}

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
  statUserOpenedPathMock.mockReset()
  useAppStore.setState(initialStoreState, true)
  Object.defineProperty(window, 'api', { configurable: true, value: originalApi })
})

describe('file-explorer explicit open ownership and symlink boundaries', () => {
  it('fails closed on directories, mismatched host owners, and stale search owners', () => {
    installDesktopOwnershipApi()
    const wtId = 'repo-1::/repo'
    seedLocalWorktree(wtId, '/repo')

    const dirNode: TreeNode = {
      name: 'src',
      path: '/repo/src',
      relativePath: 'src',
      isDirectory: true,
      depth: 0,
      operationOwner: { kind: 'local' }
    }
    expect(buildFileExplorerNodeExplicitOpenSource(dirNode, wtId)).toBeUndefined()

    const staleOwnerFile: TreeNode = {
      name: 'app.ts',
      path: '/repo/app.ts',
      relativePath: 'app.ts',
      isDirectory: false,
      depth: 0,
      operationOwner: { kind: 'ssh', connectionId: 'ssh-1' }
    }
    expect(buildFileExplorerNodeExplicitOpenSource(staleOwnerFile, wtId)).toBeUndefined()

    const mismatchedSearch = buildFileExplorerSearchResultExplicitOpenSource({
      filePath: '/repo/app.ts',
      relativePath: 'app.ts',
      owner: {
        worktreeId: wtId,
        runtimeEnvironmentId: 'env-other',
        executionHostId: 'runtime:env-other'
      }
    })
    expect(mismatchedSearch).toBeUndefined()

    const validSearch = buildFileExplorerSearchResultExplicitOpenSource({
      filePath: '/repo/app.ts',
      relativePath: 'app.ts',
      owner: {
        worktreeId: wtId,
        runtimeEnvironmentId: null,
        executionHostId: 'local'
      },
      position: { line: 14, column: 6 }
    })
    expect(validSearch).toBeDefined()
    const resolved = resolveExplicitOpenFileDirect(validSearch!, false)
    expect(resolved).toEqual({
      ok: true,
      resolved: {
        origin: { display: { hostId: 'local', workspaceKey: wtId } },
        display: { hostId: 'local', workspaceKey: wtId },
        file: {
          filePath: '/repo/app.ts',
          relativePath: 'app.ts',
          language: 'typescript'
        },
        position: { line: 14, column: 6 }
      }
    })
  })

  it('defers symlink stat until click, refuses directory targets, and preserves escaped absolute path', async () => {
    installDesktopOwnershipApi()
    const wtId = 'repo-1::/repo'
    seedLocalWorktree(wtId, '/repo')
    const symlinkNode: TreeNode = {
      name: 'link.ts',
      path: '/repo/link.ts',
      relativePath: 'link.ts',
      isDirectory: false,
      isSymlink: true,
      depth: 0,
      operationOwner: { kind: 'local' }
    }

    const source = buildFileExplorerNodeExplicitOpenSource(symlinkNode, wtId)
    expect(source).toBeDefined()
    const initial = resolveExplicitOpenFileDirect(source!, false)
    if (!initial.ok) {
      throw new Error('expected symlink initial resolution to succeed')
    }
    // Menu-open resolution must never stat symlinks (avoids premature macOS TCC prompts).
    expect(statUserOpenedPathMock).not.toHaveBeenCalled()

    statUserOpenedPathMock.mockResolvedValueOnce({ isDirectory: true, escapesWorktree: false })
    const dirRefined = await source!.refineOnOpen!(
      initial.resolved,
      () => true,
      (_key, fallback) => fallback ?? ''
    )
    expect(dirRefined).toEqual({
      ok: false,
      refusalCode: 'directory',
      message: 'Folders cannot open in an editor window.'
    })

    statUserOpenedPathMock.mockResolvedValueOnce({ isDirectory: false, escapesWorktree: true })
    const escapedRefined = await source!.refineOnOpen!(
      initial.resolved,
      () => true,
      (_key, fallback) => fallback ?? ''
    )
    expect(escapedRefined).toMatchObject({
      ok: true,
      resolved: {
        file: {
          filePath: '/repo/link.ts',
          relativePath: '/repo/link.ts'
        }
      }
    })
  })

  it('preserves paired runtime server admission and read-only grants, refusing when route disconnects', () => {
    installDesktopOwnershipApi()
    const wtId = 'repo-r::/remote/repo'
    seedRuntimeWorktree(wtId, 'env-1', '/remote/repo')
    const remoteFile: TreeNode = {
      name: 'notes.md',
      path: '/remote/repo/notes.md',
      relativePath: 'notes.md',
      isDirectory: false,
      depth: 0,
      operationOwner: {
        kind: 'runtime',
        environmentId: 'env-1',
        executionHostId: 'runtime:env-1'
      }
    }

    // Without an active paired layout route, resolution fails closed with host_unavailable.
    const sourceDisconnected = buildFileExplorerNodeExplicitOpenSource(remoteFile, wtId)
    expect(sourceDisconnected).toBeDefined()
    expect(resolveExplicitOpenFileDirect(sourceDisconnected!, false)).toEqual({
      ok: false,
      refusalCode: 'host_unavailable',
      message: 'The target workspace host is not ready.'
    })

    cleanups.push(
      provideServerLayoutApplyRoutes('env-1', (ws) =>
        ws === wtId
          ? {
              environmentId: 'env-1',
              editorServer: {
                environmentId: 'env-1',
                pairingRevision: 3,
                runtimeId: 'rt-1',
                epoch: 'epoch-7'
              },
              serverTabId: () => null,
              desktopTabId: (id) => id,
              redraw: () => {}
            }
          : null
      )
    )
    const resolved = resolveExplicitOpenFileDirect(sourceDisconnected!, false)
    expect(resolved).toEqual({
      ok: true,
      resolved: {
        origin: {
          display: {
            hostId: 'runtime:env-1',
            workspaceKey: wtId,
            server: { pairingRevision: 3, runtimeId: 'rt-1', epoch: 'epoch-7' }
          }
        },
        display: {
          hostId: 'runtime:env-1',
          workspaceKey: wtId,
          server: { pairingRevision: 3, runtimeId: 'rt-1', epoch: 'epoch-7' }
        },
        file: {
          filePath: '/remote/repo/notes.md',
          relativePath: 'notes.md',
          language: 'markdown',
          runtimeEnvironmentId: 'env-1'
        }
      }
    })

    // Read-only shared runtime sources retain readOnly: true and reject mismatched host stamps.
    expect(
      resolveExplicitOpenFileDirect(
        {
          kind: 'direct',
          worktreeId: wtId,
          filePath: '/remote/repo/notes.md',
          relativePath: 'notes.md',
          language: 'markdown',
          executionHostId: 'runtime:env-1',
          runtimeEnvironmentId: 'env-1',
          readOnly: true
        },
        false
      )
    ).toMatchObject({
      ok: true,
      resolved: {
        file: { runtimeEnvironmentId: 'env-1', readOnly: true }
      }
    })
    expect(
      resolveExplicitOpenFileDirect(
        {
          kind: 'direct',
          worktreeId: wtId,
          filePath: '/remote/repo/notes.md',
          relativePath: 'notes.md',
          language: 'markdown',
          executionHostId: 'runtime:env-1',
          runtimeEnvironmentId: 'env-other'
        },
        false
      )
    ).toEqual({
      ok: false,
      refusalCode: 'host_mismatch',
      message: 'This file does not belong to the current workspace host.'
    })
  })
})
