import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { removeTree } from '../../../../shared/file-write/windows-transient-lock-removal'
import { installRealWorkerThreadChildProcesses } from '../../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'
import { gitExecFileAsync } from '../../command-runner/git-exec-file'
import { getDiff } from './file-diff'

installRealWorkerThreadChildProcesses()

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
