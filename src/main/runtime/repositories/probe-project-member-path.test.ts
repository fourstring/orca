import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gitExecFileAsync } from '../../git/command-runner/git-exec-file'
import { Store } from '../../persistence/loading-store/store'
import { closeTestStores, createSqliteTestStore } from '../../persistence/persistence-test-harness'
import { OrcaRuntimeService } from '../orca-runtime'
import type { RpcRequest } from '../rpc/core'
import { RpcDispatcher } from '../rpc/dispatcher'
import { REPO_METHODS } from '../rpc/methods/projects/repo'
import {
  drvfsMountInfoLine,
  simulateWslHostDrive,
  wslHostDriveMountInfo
} from '../terminal/launch/wsl-host-drive-test-harness'
import { probeProjectMemberPath } from './probe-project-member-path'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const { wslHostDriveMountInfo } = await import('../terminal/launch/wsl-host-drive-test-harness')
  const readFile = (...args: Parameters<typeof actual.readFile>) =>
    args[0] === '/proc/self/mountinfo'
      ? Promise.resolve(wslHostDriveMountInfo.text)
      : actual.readFile(...args)
  return { ...actual, default: { ...actual, readFile }, readFile }
})

describe('probeProjectMemberPath and project.probeMemberPath RPC', () => {
  let sandbox: string
  let store: Store
  let dispatcher: RpcDispatcher

  beforeEach(async () => {
    sandbox = await realpath(await mkdtemp(join(tmpdir(), 'orca-probe-member-')))
    store = createSqliteTestStore(Store, { dataFile: join(sandbox, 'profile', 'data.json') })
    dispatcher = new RpcDispatcher({
      runtime: new OrcaRuntimeService(store),
      methods: REPO_METHODS
    })
  })

  afterEach(async () => {
    await closeTestStores()
    if (sandbox) {
      await rm(sandbox, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  const dispatch = (
    params: RpcRequest['params'],
    options?: Parameters<RpcDispatcher['dispatch']>[1]
  ) =>
    dispatcher.dispatch(
      { id: 'probe-req', authToken: 'test', method: 'project.probeMemberPath', params },
      options
    )

  it('classifies a real Git repo with origin remote and a plain folder', async () => {
    const repoDir = join(sandbox, 'api-service')
    const plainDir = join(sandbox, 'shared-docs')
    await mkdir(repoDir, { recursive: true })
    await mkdir(plainDir, { recursive: true })
    await gitExecFileAsync(['init'], { cwd: repoDir })
    await gitExecFileAsync(['remote', 'add', 'origin', 'https://github.com/acme/api-service.git'], {
      cwd: repoDir
    })

    const gitResult = await probeProjectMemberPath(repoDir)
    expect(gitResult).toEqual({
      path: repoDir,
      displayName: 'api-service',
      kind: 'git',
      gitRemoteIdentity: {
        canonicalKey: 'github.com/acme/api-service',
        remoteName: 'origin',
        remoteUrl: 'https://github.com/acme/api-service.git'
      }
    })

    const folderResult = await probeProjectMemberPath(plainDir)
    expect(folderResult).toEqual({
      path: plainDir,
      displayName: 'shared-docs',
      kind: 'folder'
    })
  })

  it('rejects non-directories, null-byte paths, and treats symlinked .git markers as plain folders', async () => {
    const filePath = join(sandbox, 'notes.txt')
    await writeFile(filePath, 'hello', 'utf8')
    await expect(probeProjectMemberPath(filePath)).rejects.toThrow(/not a directory/i)
    await expect(probeProjectMemberPath(`${sandbox}\0bad`)).rejects.toThrow(/null bytes/i)

    const targetGitDir = join(sandbox, 'real-git-dir')
    const spoofedDir = join(sandbox, 'spoofed-repo')
    await mkdir(targetGitDir, { recursive: true })
    await mkdir(spoofedDir, { recursive: true })
    let linked = false
    try {
      await symlink(
        targetGitDir,
        join(spoofedDir, '.git'),
        process.platform === 'win32' ? 'junction' : 'dir'
      )
      linked = true
    } catch {
      // Unprivileged Windows environments without symlink permission still exercise directory/null guards above.
    }
    if (linked) {
      const result = await probeProjectMemberPath(spoofedDir)
      expect(result.kind).toBe('folder')
    }
  })

  it('enforces owner-only access and refuses WSL Windows-drive Git members while allowing plain folders', async () => {
    const drive = join(sandbox, 'mnt-c')
    const driveRepo = join(drive, 'repo')
    const driveDocs = join(drive, 'docs')
    await mkdir(driveRepo, { recursive: true })
    await mkdir(driveDocs, { recursive: true })
    await gitExecFileAsync(['init'], { cwd: driveRepo })

    const encodeMountInfoField = (value: string) =>
      value.replace(/\\/g, '\\134').replace(/ /g, '\\040')
    const restore = simulateWslHostDrive(encodeMountInfoField(driveRepo))
    wslHostDriveMountInfo.text += drvfsMountInfoLine(encodeMountInfoField(driveDocs))
    try {
      const denied = await dispatch(
        { path: driveDocs },
        { caller: { kind: 'paired-device', deviceId: 'desktop-1', agent: true } }
      )
      expect(denied).toMatchObject({ ok: false })

      const ownerOptions = { caller: { kind: 'paired-device' as const, deviceId: 'desktop-1' } }
      const refusedGit = await dispatch({ path: driveRepo }, ownerOptions)
      expect(refusedGit).toMatchObject({ ok: false })

      const allowedFolder = await dispatch({ path: driveDocs }, ownerOptions)
      expect(allowedFolder).toMatchObject({
        ok: true,
        result: { path: driveDocs, displayName: 'docs', kind: 'folder' }
      })
    } finally {
      restore()
    }
  })
})
