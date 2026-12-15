import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { removeTree } from '../../../../shared/file-write/windows-transient-lock-removal'
import { installRealWorkerThreadChildProcesses } from '../../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'
import { gitExecFileAsync } from '../../command-runner/git-exec-file'
import { getDiff } from './file-diff'
import { getStatus } from '../status/status-read'
import { validateLocalDiffOldPath } from '../../../ipc/filesystem/source-control/filesystem-git-status-handlers'
import { validateGitRelativeFilePath } from '../../../filesystem/local-file-io/filesystem-path-containment'
import { validateRuntimeDiffOldPath } from '../../../runtime/integrations/git/runtime-git-diff-commands'

installRealWorkerThreadChildProcesses()

it('rejects unsafe raw rename components before normalization at both ingresses and in the reader', async () => {
  const local = (oldPath: string) =>
    validateGitRelativeFilePath(tmpdir(), validateLocalDiffOldPath({ oldPath })!)
  for (const raw of [
    'inner/../app.ts',
    '../escape',
    'x\0y',
    'x\ry',
    'x\ny',
    '/abs',
    'C:/abs',
    '\\abs',
    'inner\\..\\app.ts'
  ]) {
    expect(() => local(raw)).toThrow()
    expect(() => validateRuntimeDiffOldPath(raw)).toThrow()
    await expect(getDiff(tmpdir(), 'new.ts', false, true, { oldPath: raw })).rejects.toThrow()
  }
  for (const name of ['-old file:ok', 'nested/:old']) {
    expect(local(name).replaceAll('\\', '/')).toBe(name)
    expect(validateRuntimeDiffOldPath(name)).toBe(name)
  }
})

it('pins the HEAD actually read and distinguishes stage-0 replacements with unchanged line counts', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'orca-index-proof-'))
  const git = async (...args: string[]) =>
    (await gitExecFileAsync(args, { cwd: repo })).stdout.trim()
  const commit = () =>
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=.git/hooks',
      'commit',
      '-qm',
      'next'
    )
  const file = join(repo, 'app.ts')
  try {
    await git('init', '-q')
    await git('config', 'core.autocrlf', 'false')
    await writeFile(file, 'old\n')
    await git('add', '--', 'app.ts')
    await commit()
    const first = await getStatus(repo)
    await writeFile(file, 'next\n')
    await git('add', '--', 'app.ts')
    await commit()
    const nextHead = await git('rev-parse', 'HEAD')
    expect(first.head).not.toBe(nextHead)
    await writeFile(file, 'foo\n')
    await git('add', '--', 'app.ts')
    const foo = await git('rev-parse', ':0:app.ts')
    await writeFile(file, 'bar\n')
    const read = (staged: boolean) => getDiff(repo, 'app.ts', staged)
    expect(await read(true)).toMatchObject({
      headSha: nextHead,
      originalContent: 'next\n',
      modifiedContent: 'foo\n',
      indexOid: foo
    })
    expect(await read(false)).toMatchObject({ originalContent: 'foo\n', indexOid: foo })
    const before = await getStatus(repo)
    await writeFile(join(repo, 'blob'), 'baz\n')
    const baz = await git('hash-object', '-w', 'blob')
    await git('update-index', '--cacheinfo', `100644,${baz},app.ts`)
    const after = await getStatus(repo)
    for (const area of ['staged', 'unstaged']) {
      const identity = { area, path: 'app.ts', added: 1, removed: 1 }
      expect(before.entries.find((entry) => entry.area === area)).toMatchObject({
        ...identity,
        indexOid: foo
      })
      expect(after.entries.find((entry) => entry.area === area)).toMatchObject({
        ...identity,
        indexOid: baz
      })
    }
    expect(await read(true)).toMatchObject({
      headSha: nextHead,
      modifiedContent: 'baz\n',
      indexOid: baz
    })
    expect(await read(false)).toMatchObject({ originalContent: 'baz\n', indexOid: baz })
    await writeFile(file, 'line\n'.repeat(121000))
    expect(await read(false)).toMatchObject({ largeDiffRenderLimit: { limited: true } })
    expect((await read(true)).indexOid).toBe(baz)
  } finally {
    await removeTree(repo)
  }
})

it('classifies HEAD:old against disk:new independently of the staged body and cached HEAD:new', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'orca-changes-rename-'))
  const git = (...args: string[]) => gitExecFileAsync(args, { cwd: repo })
  const original = 'a'.repeat(3_100_000)
  try {
    await git('init', '-q')
    await writeFile(join(repo, 'old.ts'), original)
    await git('add', '--', 'old.ts')
    await git(
      '-c',
      'user.name=Diff Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=.git/hooks',
      'commit',
      '-qm',
      'initial'
    )
    await git('mv', 'old.ts', 'new.ts')
    await writeFile(join(repo, 'new.ts'), 'small')
    const read = () => getDiff(repo, 'new.ts', false, true, { oldPath: 'old.ts' })
    expect(await getDiff(repo, 'new.ts', true, false, { oldPath: 'old.ts' })).toMatchObject({
      largeDiffRenderLimit: { limited: true }
    })
    expect((await getDiff(repo, 'new.ts', false, true)).originalContent).toBe('')
    expect(await read()).toMatchObject({
      kind: 'text',
      originalContent: original,
      modifiedContent: 'small'
    })
    await writeFile(join(repo, 'new.ts'), Buffer.from([0, 1, 0, 2]))
    await git('add', '--', 'new.ts')
    await writeFile(join(repo, 'new.ts'), 'smaller')
    expect(await read()).toMatchObject({
      kind: 'text',
      originalContent: original,
      modifiedContent: 'smaller'
    })
  } finally {
    await removeTree(repo)
  }
})
