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
import { InlineChatCreateParams } from '../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { createInlineChatRepoIdentityResolver } from '../../../inline-chat/inline-chat-repo-identity'
import { classifyInlineChatWorktreeSelection } from '../../../inline-chat/inline-chat-service-reanchor'

installRealWorkerThreadChildProcesses()

async function selectionRepo() {
  const repo = await mkdtemp(join(tmpdir(), 'orca-selection-proof-'))
  const run = async (args: string[], stdin?: string) =>
    (await gitExecFileAsync(args, { cwd: repo, stdin })).stdout.trim()
  const git = (...args: string[]) => run(args)
  const workspace = {
    workspaceId: 'fixture',
    workspaceRoot: repo,
    workspaceKind: 'git',
    executionHostId: 'local',
    worktreeIdentityKey: 'wt2:local:fixture',
    worktreeBaseRef: null
  } as const
  const context = {
    platform: process.platform,
    repoIdentityResolver: createInlineChatRepoIdentityResolver()
  }
  const classify = async (request: object) => {
    const params = InlineChatCreateParams.parse({
      worktree: 'fixture',
      agent: 'codex',
      filePath: 'app.ts',
      range: { startLine: 1, startCol: 1, endLine: 1, endCol: 4 },
      selectedRawText: 'foo',
      ...request
    })
    if ('anchorId' in params) {
      throw new Error('expected new anchor')
    }
    return (await classifyInlineChatWorktreeSelection(context, workspace, params)).classified
  }
  const init = async (path: string, content: string) => {
    await git('init', '-q')
    await git('config', 'core.autocrlf', 'false')
    await git('config', 'user.name', 'Fixture')
    await git('config', 'user.email', 'fixture@example.invalid')
    await git('config', 'commit.gpgsign', 'false')
    await writeFile(join(repo, path), content)
    await git('add', '--', path)
    await git('-c', 'core.hooksPath=.git/hooks', 'commit', '-qm', 'base')
    return git('rev-parse', 'HEAD')
  }
  return { repo, git, run, classify, init }
}

it('classifies the index at the destination of RM even after the original path is staged again', async () => {
  const { repo, git, classify, init } = await selectionRepo()
  try {
    const headSha = await init('old.ts', 'foo\n')
    await git('mv', 'old.ts', 'new.ts')
    await writeFile(join(repo, 'new.ts'), 'bar\n')
    const status = await getStatus(repo)
    for (const area of ['staged', 'unstaged']) {
      expect(status.entries.find((entry) => entry.area === area)).toMatchObject({
        path: 'new.ts',
        oldPath: 'old.ts'
      })
    }
    const diff = await getDiff(repo, 'new.ts', false)
    const expectedIndexOid = await git('rev-parse', ':0:new.ts')
    expect(diff).toMatchObject({ originalContent: 'foo\n', indexOid: expectedIndexOid })
    const selection = {
      filePath: 'new.ts',
      expectedIndexOid,
      viewTarget: { kind: 'index', headSha },
      isDiffOriginalSide: true
    }
    const original = await classify(selection)
    expect(original).toMatchObject({ anchorFilePath: 'new.ts', anchorKind: 'uncommitted' })
    await writeFile(join(repo, 'old.ts'), 'foo different file\n')
    await git('add', '--', 'old.ts')
    expect(await classify(selection)).toEqual(original)
    await expect(classify({ ...selection, filePath: 'old.ts' })).rejects.toThrow(
      /index has changed/
    )
  } finally {
    await removeTree(repo)
  }
})

it('rechecks stage zero rather than accepting an overlapping selection on a different blob', async () => {
  const { repo, git, run, classify, init } = await selectionRepo()
  try {
    const headSha = await init('app.ts', 'old\n')
    const blob = (text: string) => run(['hash-object', '-w', '--stdin'], text)
    const stage = (oid: string) => git('update-index', '--cacheinfo', `100644,${oid},app.ts`)
    const first = await blob('foo first\n')
    const other = await blob('foo other\n')
    await stage(first)
    await writeFile(join(repo, 'app.ts'), 'bar\n')
    const target = { viewTarget: { kind: 'index', headSha } }
    const selected = { ...target, expectedIndexOid: first }
    for (const isDiffOriginalSide of [false, true]) {
      expect(await getDiff(repo, 'app.ts', !isDiffOriginalSide)).toMatchObject({ indexOid: first })
      expect(await classify({ ...selected, isDiffOriginalSide })).toMatchObject({
        selectedLinesSha256: '3ed2dc893eb51fa2989cf4127c8a26345812a8f8793204e613214e9e5ca762c7'
      })
    }
    await stage(other)
    for (const isDiffOriginalSide of [false, true]) {
      await expect(classify({ ...selected, isDiffOriginalSide })).rejects.toThrow(
        /index has changed/
      )
      expect(
        await classify({ ...target, expectedIndexOid: other, isDiffOriginalSide })
      ).toMatchObject({
        selectedLinesSha256: '560f380bd4e8d41b5bfba8233f7bf2938c6fa36b6437947deed6195f870e9b3e'
      })
    }
    expect(await classify(target)).toMatchObject({ uncommittedSource: 'index' })
    await git('update-index', '--force-remove', '--', 'app.ts')
    await expect(classify(selected)).rejects.toThrow(/index has changed/)
    await run(
      ['update-index', '--index-info'],
      `100644 ${first} 2\tapp.ts\n100644 ${other} 3\tapp.ts\n`
    )
    await expect(classify(selected)).rejects.toThrow(/index has changed/)
  } finally {
    await removeTree(repo)
  }
})

it('classifies a dirty selection against the new HEAD even with unchanged index and disk', async () => {
  const { repo, git, run, classify, init } = await selectionRepo()
  try {
    const headSha = await init('app.ts', 'old\n')
    await writeFile(join(repo, 'app.ts'), 'foo\n')
    await git('add', '--', 'app.ts')
    await writeFile(join(repo, 'app.ts'), 'bar\n')
    const row = await getDiff(repo, 'app.ts', false)
    const index = (sha: string) =>
      classify({
        viewTarget: { kind: 'index', headSha: sha },
        expectedIndexOid: row.indexOid,
        isDiffOriginalSide: true
      })
    const dirty = (sha: string) =>
      classify({
        viewTarget: { kind: 'working-tree', headSha: sha },
        dirtyBuffer: { kind: 'full', content: 'old\n' },
        selectedRawText: 'old'
      })
    expect(await dirty(headSha)).toMatchObject({ anchorKind: 'commit', originCommitSha: headSha })
    const move = async (tree: string) => {
      const child = await git('commit-tree', tree, '-p', 'HEAD', '-m', 'child')
      await git('update-ref', 'HEAD', child)
      return child
    }
    const empty = await move(await git('rev-parse', 'HEAD^{tree}'))
    await expect(index(headSha)).rejects.toThrow(/HEAD has changed/)
    expect(await index(empty)).toMatchObject({ baseCommitSha: empty })
    const zip = await run(['hash-object', '-w', '--stdin'], 'zip\n')
    const child = await move(await run(['mktree'], `100644 blob ${zip}\tapp.ts\n`))
    expect(await getDiff(repo, 'app.ts', false)).toMatchObject({
      originalContent: 'foo\n',
      modifiedContent: 'bar\n',
      indexOid: row.indexOid
    })
    await expect(dirty(headSha)).rejects.toThrow(/HEAD has changed/)
    expect(await dirty(child)).toMatchObject({
      anchorKind: 'uncommitted',
      baseCommitSha: child,
      originCommitSha: null
    })
  } finally {
    await removeTree(repo)
  }
})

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
