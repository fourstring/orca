import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FILE_TASK_FOLDER_ROOT_RUNTIME_CAPABILITY } from '../../../../../shared/file-access/files-runtime-capabilities'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { hostWorktreeTarget } from '../../../../../shared/worktree/host-qualified-identity'
import { gitExecFileAsync } from '../../../../git/command-runner/git-exec-file'
import { Store } from '../../../../persistence/loading-store/store'
import {
  closeTestStores,
  createSqliteTestStore
} from '../../../../persistence/persistence-test-harness'
import { OrcaRuntimeService } from '../../../orca-runtime'
import type { RpcResponse } from '../../core'
import { RpcDispatcher } from '../../dispatcher'
import { FILE_METHODS } from './files'

function extractEntryNames(response: RpcResponse): string[] {
  expect(response.ok).toBe(true)
  if (!response.ok || !Array.isArray(response.result)) {
    throw new Error('Expected directory listing array')
  }
  return response.result.flatMap((entry) =>
    typeof entry === 'object' && entry !== null && 'name' in entry && typeof entry.name === 'string'
      ? [entry.name]
      : []
  )
}

function isReadyStreamReply(reply: RpcResponse): boolean {
  return (
    reply.ok &&
    typeof reply.result === 'object' &&
    reply.result !== null &&
    'type' in reply.result &&
    reply.result.type === 'ready'
  )
}

describe('files.task-folder-root.v1 RPC root resolution', () => {
  let sandbox: string
  let store: Store
  let runtime: OrcaRuntimeService
  let dispatcher: RpcDispatcher
  let taskRoot: string
  let anchorCheckout: string
  let companionCheckout: string
  let worktreeId: string

  beforeEach(async () => {
    sandbox = await realpath(await mkdtemp(join(tmpdir(), 'orca-task-folder-files-')))
    const anchorRepo = join(sandbox, 'repos', 'repo-a')
    const companionRepo = join(sandbox, 'repos', 'repo-b')
    taskRoot = join(sandbox, 'workspaces', 'task-1')
    anchorCheckout = join(taskRoot, 'repo-a')
    companionCheckout = join(taskRoot, 'repo-b')

    await mkdir(anchorRepo, { recursive: true })
    await mkdir(companionRepo, { recursive: true })
    await mkdir(taskRoot, { recursive: true })

    for (const dir of [anchorRepo, companionRepo]) {
      await gitExecFileAsync(['init'], { cwd: dir })
      await gitExecFileAsync(['config', 'user.email', 'test@example.com'], { cwd: dir })
      await gitExecFileAsync(['config', 'user.name', 'Test'], { cwd: dir })
      await writeFile(join(dir, 'README.md'), 'init\n', 'utf8')
      await gitExecFileAsync(['add', '.'], { cwd: dir })
      await gitExecFileAsync(['commit', '-m', 'init'], { cwd: dir })
    }

    await gitExecFileAsync(['worktree', 'add', '-b', 'task-1', anchorCheckout], { cwd: anchorRepo })
    await gitExecFileAsync(['worktree', 'add', '-b', 'task-1', companionCheckout], {
      cwd: companionRepo
    })
    await writeFile(join(anchorCheckout, 'anchor.txt'), 'from-anchor\n', 'utf8')
    await writeFile(join(companionCheckout, 'companion.txt'), 'from-companion\n', 'utf8')

    store = createSqliteTestStore(Store, { dataFile: join(sandbox, 'profile', 'data.json') })
    const repoId = 'repo-a-id'
    store.addRepo({
      id: repoId,
      path: anchorRepo,
      displayName: 'repo-a',
      badgeColor: '#64748b',
      addedAt: Date.now()
    })
    worktreeId = `${repoId}::${anchorCheckout}`
    store.setWorktreeMeta(hostWorktreeTarget({ id: worktreeId, hostId: LOCAL_EXECUTION_HOST_ID }), {
      taskFolderId: 'tf-1',
      taskFolderRoot: taskRoot,
      taskFolderMembers: [
        {
          memberId: 'm-a',
          displayName: 'repo-a',
          kind: 'git',
          sourcePath: anchorRepo,
          checkoutPath: anchorCheckout,
          relativePath: 'repo-a',
          repoId,
          branch: 'task-1'
        },
        {
          memberId: 'm-b',
          displayName: 'repo-b',
          kind: 'git',
          sourcePath: companionRepo,
          checkoutPath: companionCheckout,
          relativePath: 'repo-b',
          branch: 'task-1'
        }
      ]
    })

    runtime = new OrcaRuntimeService(store)
    dispatcher = new RpcDispatcher({ runtime, methods: FILE_METHODS })
  })

  afterEach(async () => {
    await closeTestStores()
    if (sandbox) {
      await rm(sandbox, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  it('lists, reads, and writes across sibling checkouts for capable clients while keeping anchor-root compatibility for legacy clients', async () => {
    const legacyDir = await dispatcher.dispatch(
      {
        id: 'legacy-dir',
        authToken: 'test',
        method: 'files.readDir',
        params: { worktree: `id:${worktreeId}`, relativePath: '' }
      },
      { clientKind: 'runtime', caller: { kind: 'paired-device', deviceId: 'dev-1' } }
    )
    const legacyNames = extractEntryNames(legacyDir)
    expect(legacyNames).toContain('anchor.txt')
    expect(legacyNames).not.toContain('repo-b')

    const capableOptions = {
      clientKind: 'runtime' as const,
      caller: { kind: 'paired-device' as const, deviceId: 'dev-1' },
      clientCapabilities: [FILE_TASK_FOLDER_ROOT_RUNTIME_CAPABILITY]
    }

    const taskDir = await dispatcher.dispatch(
      {
        id: 'task-dir',
        authToken: 'test',
        method: 'files.readDir',
        params: { worktree: `id:${worktreeId}`, relativePath: '' }
      },
      capableOptions
    )
    const taskNames = extractEntryNames(taskDir)
    expect(taskNames).toContain('repo-a')
    expect(taskNames).toContain('repo-b')

    const readCompanion = await dispatcher.dispatch(
      {
        id: 'read-companion',
        authToken: 'test',
        method: 'files.read',
        params: { worktree: `id:${worktreeId}`, relativePath: 'repo-b/companion.txt' }
      },
      capableOptions
    )
    expect(readCompanion).toMatchObject({
      ok: true,
      result: { content: 'from-companion\n' }
    })

    const writeCompanion = await dispatcher.dispatch(
      {
        id: 'write-companion',
        authToken: 'test',
        method: 'files.write',
        params: {
          worktree: `id:${worktreeId}`,
          relativePath: 'repo-b/written.txt',
          content: 'saved-remote\n',
          expectedExecutionHostId: LOCAL_EXECUTION_HOST_ID
        }
      },
      capableOptions
    )
    expect(writeCompanion).toMatchObject({ ok: true })
    expect(await readFile(join(companionCheckout, 'written.txt'), 'utf8')).toBe('saved-remote\n')
  })

  it('propagates the task-folder file root capability into streaming files.watch calls', async () => {
    const resolvedPaths: string[] = []
    const origWatch = runtime.watchFileExplorer.bind(runtime)
    vi.spyOn(runtime, 'watchFileExplorer').mockImplementation(async (selector) => {
      const target = await runtime.resolveRuntimeFileTarget(selector)
      resolvedPaths.push(target.worktree.path)
      return async () => undefined
    })

    const controller = new AbortController()
    const replies: unknown[] = []
    await dispatcher.dispatchStreamingObjects(
      {
        id: 'watch-req',
        authToken: 'test',
        method: 'files.watch',
        params: { worktree: `id:${worktreeId}` }
      },
      (reply) => {
        replies.push(reply)
        if (isReadyStreamReply(reply)) {
          controller.abort()
        }
      },
      {
        clientKind: 'runtime',
        caller: { kind: 'paired-device', deviceId: 'dev-1' },
        clientCapabilities: [FILE_TASK_FOLDER_ROOT_RUNTIME_CAPABILITY],
        signal: controller.signal
      }
    )

    expect(resolvedPaths).toEqual([taskRoot])
    expect(origWatch).toBeTypeOf('function')
  })
})
