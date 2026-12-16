import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { removeTree } from '../../../../shared/file-write/windows-transient-lock-removal'
import { installRealWorkerThreadChildProcesses } from '../../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'
import { gitExecFileAsync } from '../../command-runner/git-exec-file'
import { getDiff } from './file-diff'
import { computeConservativeLineDiffHunks } from '../../../../shared/inline-chat/git-hunk-line-mapper'
import { getStatus } from '../status/status-read'
import { getSubmoduleStatus } from '../submodules/submodule-status'
import { validateLocalDiffOldPath } from '../../../ipc/filesystem/source-control/filesystem-git-status-handlers'
import { validateGitRelativeFilePath } from '../../../filesystem/local-file-io/filesystem-path-containment'
import { validateRuntimeDiffOldPath } from '../../../runtime/integrations/git/runtime-git-diff-commands'
import {
  InlineChatCreateParams,
  InlineChatReanchorParams
} from '../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { InlineChatService } from '../../../inline-chat/inline-chat-service'
import {
  createInProcessInlineChatDbWorkerClient,
  makeLocalInlineChatRuntime
} from '../../../inline-chat/db-worker/inline-chat-db-worker.test-fixture'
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

const otherDigest = 'c76d2cde1e2adde300f6a21a501a6cfbbdb7926a0bb1ab623ad151a2190b0304'

it.each(['disk', 'textconv', 'smudge'] as const)(
  'rejects unseen %s bytes before create or durable reanchor',
  async (mode) => {
    const { repo, git, init, run, classify } = await selectionRepo()
    const dbPath = join(repo, '.git', 'content.db')
    const client = createInProcessInlineChatDbWorkerClient()
    const service = () =>
      new InlineChatService({
        runtime: makeLocalInlineChatRuntime(repo, 'git'),
        dbPath,
        dbWorkerClient: client,
        domainDbPath: null,
        getHost: () => null,
        subscribeHostChanged: () => () => {}
      })
    let active: InlineChatService | undefined
    try {
      const filePath = 'app.ts'
      const disk = join(repo, filePath)
      const original = await init(filePath, 'old\n')
      const prior = await classify({
        viewTarget: { kind: 'commit', commitSha: original },
        selectedRawText: 'old'
      })
      const seed = await client.openDatabase(dbPath)
      const created = await seed.createAnchorAndThread(prior, {
        sessionId: 'old-session',
        forkKind: 'root',
        originWorkspaceId: `git::${repo}`,
        originWorktreeIdentityKey: 'wt2:local:git-1'
      })
      const anchorId = created.anchor.id
      const before = await seed.getAnchorWithDetails(anchorId)
      await seed.close()
      const transformed = mode !== 'disk'
      const headText = transformed ? 'foo stable\nfoo first\n' : 'foo first\n'
      await writeFile(disk, headText)
      await git('add', '--', filePath)
      await git('-c', 'core.hooksPath=.git/hooks', 'commit', '-qm', 'next')
      const headSha = await git('rev-parse', 'HEAD')
      const oid = await run(
        ['hash-object', '-w', '--stdin'],
        transformed ? 'foo stable\nfoo other\n' : 'stage\n'
      )
      await git('update-index', '--cacheinfo', `100644,${oid},app.ts`)
      await writeFile(disk, transformed ? 'bar\n' : 'foo other\n')
      if (transformed) {
        await git('config', 'diff.selection.textconv', 'sed 1d')
        await git('config', 'filter.selection.smudge', 'sed 1d')
        await writeFile(
          join(repo, '.git', 'info', 'attributes'),
          `app.ts diff=selection${mode === 'smudge' ? ' filter=selection' : ''}\n`
        )
      }
      const diff = await getDiff(repo, filePath, mode === 'textconv')
      expect(mode === 'smudge' ? diff.originalContent : diff.modifiedContent).toBe('foo other\n')
      if (transformed) {
        expect(diff.indexOid).toBeUndefined()
        if (mode === 'textconv') {
          expect(diff).toMatchObject({ originalTransformed: true, originalContent: 'foo first\n' })
          await expect(
            classify({
              viewTarget: { kind: 'commit', commitSha: headSha },
              expectedContentSha256:
                'b565b75c9a2282a6dce270745f4a1853229900e04da4125c79662ae7d54c7e20'
            })
          ).rejects.toThrow(/content has changed/)
        }
      } else {
        await writeFile(disk, headText)
      }
      const request = {
        filePath,
        worktree: `git::${repo}`,
        selectedRawText: 'foo',
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 4 },
        viewTarget: { kind: transformed ? 'index' : 'working-tree', headSha },
        expectedContentSha256: otherDigest,
        ...(transformed ? { expectedIndexOid: oid } : {})
      }
      const reanchor = InlineChatReanchorParams.parse({ ...request, anchorId })
      active = service()
      await expect(
        active.create(InlineChatCreateParams.parse({ ...request, agent: 'codex' }))
      ).rejects.toThrow(/content has changed/)
      await expect(active.reanchor(reanchor)).rejects.toThrow(/content has changed/)
      await active.dispose()
      const check = await client.openDatabase(dbPath, { fileMustExist: true })
      expect(await check.getAnchorWithDetails(anchorId)).toEqual(before)
      expect(await check.getThreadBySessionId('old-session')).toEqual(created.thread)
      await check.close()
      if (transformed) {
        const raw = {
          ...request,
          expectedContentSha256: '42c26c58a21f02e3b8fef77b6be78d60ecc8eef5cabaadce7ea3db68ffd31159'
        }
        expect(await classify(raw)).toMatchObject({
          anchorKind: 'commit',
          originCommitSha: headSha
        })
      } else {
        await writeFile(disk, 'foo other\r\n')
        expect(await classify(request)).toMatchObject({
          anchorKind: 'uncommitted',
          baseCommitSha: headSha
        })
        active = service()
        await active.reanchor(reanchor)
        await active.dispose()
        const reopened = await client.openDatabase(dbPath, { fileMustExist: true })
        const updated = await reopened.getAnchorWithDetails(anchorId)
        expect(updated?.anchor).toMatchObject({
          anchorKind: 'uncommitted',
          baseCommitSha: headSha,
          selectedLinesSha256: '560f380bd4e8d41b5bfba8233f7bf2938c6fa36b6437947deed6195f870e9b3e'
        })
        expect(updated?.anchor.reanchoredHistory).toHaveLength(1)
        await reopened.close()
      }
      active = undefined
    } finally {
      await active?.dispose()
      client.dispose()
      await removeTree(repo)
    }
  }
)

it('qualifies the mutable file HEAD by the inner repository, then rejects actual submodule drift', async () => {
  const parent = await selectionRepo()
  const inner = await selectionRepo()
  try {
    const child = await inner.init('app.ts', 'foo first\n')
    await parent.init('parent.ts', 'parent\n')
    const root = 'libs/sub'
    await parent.git(
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      '--',
      inner.repo,
      root
    )
    await parent.git('-c', 'core.hooksPath=.git/hooks', 'commit', '-qm', 'submodule')
    const filePath = `${root}/app.ts`
    await writeFile(join(parent.repo, filePath), 'foo other\n')
    expect((await getStatus(parent.repo)).head).not.toBe(child)
    expect((await getSubmoduleStatus(parent.repo, root)).entries).toMatchObject([
      { path: 'app.ts', area: 'unstaged' }
    ])
    const read = await getDiff(parent.repo, filePath, false)
    expect(read).toMatchObject({
      headSha: child,
      submoduleRoot: root,
      modifiedContent: 'foo other\n'
    })
    const request = {
      filePath,
      viewTarget: { kind: 'working-tree', headSha: read.headSha },
      expectedContentSha256: otherDigest
    }
    expect(await parent.classify(request)).toMatchObject({
      anchorFilePath: 'app.ts',
      anchorKind: 'uncommitted',
      baseCommitSha: child
    })
    await parent.git(
      '-C',
      root,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-qm',
      'advance child'
    )
    await expect(parent.classify(request)).rejects.toThrow(/HEAD has changed/)
  } finally {
    await removeTree(parent.repo)
    await removeTree(inner.repo)
  }
})

it('leaves SQLite history and the root session intact on stale HEAD or stale stage-zero reanchor', async () => {
  const { repo, git, run, classify, init } = await selectionRepo()
  const dbPath = join(repo, '.git', 'selection.db')
  const client = createInProcessInlineChatDbWorkerClient()
  const service = () =>
    new InlineChatService({
      runtime: makeLocalInlineChatRuntime(repo, 'git'),
      dbPath,
      dbWorkerClient: client,
      domainDbPath: null,
      getHost: () => null,
      subscribeHostChanged: () => () => {}
    })
  let active: InlineChatService | undefined
  try {
    const headSha = await init('app.ts', 'old\n')
    const prior = { kind: 'commit', commitSha: headSha }
    const clean = { kind: 'working-tree', headSha }
    const previous = await classify({ viewTarget: prior, selectedRawText: 'old' })
    const seed = await client.openDatabase(dbPath)
    const created = await seed.createAnchorAndThread(previous, {
      sessionId: 'selection-session',
      forkKind: 'root',
      originWorkspaceId: `git::${repo}`,
      originWorktreeIdentityKey: 'wt2:local:git-1'
    })
    const anchorId = created.anchor.id
    const before = await seed.getAnchorWithDetails(anchorId)
    expect(before?.threads).toEqual([created.thread])
    expect(before?.anchor.reanchoredHistory).toEqual([])
    await seed.close()
    const blob = (text: string) => run(['hash-object', '-w', '--stdin'], text)
    const stage = (oid: string) => git('update-index', '--cacheinfo', `100644,${oid},app.ts`)
    const first = await blob('foo first\n')
    const other = await blob('foo other\n')
    await stage(first)
    const disk = { viewTarget: clean, selectedRawText: 'old' }
    expect(await classify(disk)).toMatchObject({ anchorKind: 'commit', originCommitSha: headSha })
    const zip = await blob('zip\n')
    const tree = await run(['mktree'], `100644 blob ${zip}\tapp.ts\n`)
    const child = await git('commit-tree', tree, '-p', headSha, '-m', 'next')
    await git('update-ref', 'HEAD', child)
    const params = (selection: object) =>
      InlineChatReanchorParams.parse({
        anchorId,
        worktree: `git::${repo}`,
        filePath: 'app.ts',
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 4 },
        ...selection
      })
    active = service()
    await expect(active.reanchor(params(disk))).rejects.toThrow(/HEAD has changed/)
    await expect(
      active.create(
        InlineChatCreateParams.parse({
          agent: 'codex',
          worktree: `git::${repo}`,
          filePath: 'app.ts',
          range: params(disk).range,
          ...disk
        })
      )
    ).rejects.toThrow(/HEAD has changed/)
    await expect(classify(disk)).rejects.toThrow(/HEAD has changed/)
    await expect(classify({ viewTarget: { kind: 'index', headSha } })).rejects.toThrow(
      /HEAD has changed/
    )
    expect(await classify({ viewTarget: prior, selectedRawText: 'old' })).toMatchObject({
      originCommitSha: headSha
    })
    expect(await classify({ ...disk, viewTarget: { ...clean, headSha: child } })).toMatchObject({
      anchorKind: 'uncommitted',
      baseCommitSha: child
    })
    const request = params({
      viewTarget: { kind: 'index', headSha: child },
      selectedRawText: 'foo',
      expectedIndexOid: first
    })
    const unchanged = async () => {
      await active?.dispose()
      const db = await client.openDatabase(dbPath, { fileMustExist: true })
      expect(await db.getAnchorWithDetails(anchorId)).toEqual(before)
      expect(await db.getThreadBySessionId('selection-session')).toEqual(created.thread)
      await db.close()
      active = service()
    }
    await unchanged()
    for (const staged of [true, false]) {
      await stage(first)
      const shown = await getDiff(repo, 'app.ts', staged)
      expect(staged ? shown.modifiedContent : shown.originalContent).toBe('foo first\n')
      expect(shown.indexOid).toBe(first)
      await stage(other)
      await expect(active.reanchor(request)).rejects.toThrow(/index has changed/)
      await unchanged()
    }
    await git('update-index', '--force-remove', '--', 'app.ts')
    await expect(active.reanchor(request)).rejects.toThrow(/index has changed/)
    await run(
      ['update-index', '--index-info'],
      `100644 ${first} 2\tapp.ts\n100644 ${other} 3\tapp.ts\n`
    )
    await expect(active.reanchor(request)).rejects.toThrow(/index has changed/)
    await unchanged()
    await stage(first)
    await active.reanchor(request)
    await active.dispose()
    active = undefined
    const verify = await client.openDatabase(dbPath, { fileMustExist: true })
    const updated = await verify.getAnchorWithDetails(anchorId)
    expect(updated?.anchor).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedSource: 'index',
      baseCommitSha: child,
      selectedLinesSha256: '3ed2dc893eb51fa2989cf4127c8a26345812a8f8793204e613214e9e5ca762c7'
    })
    expect(updated?.anchor.reanchoredHistory).toHaveLength(1)
    expect(updated?.threads).toMatchObject([
      { id: created.thread.id, sessionId: 'selection-session', anchorId }
    ])
    await verify.close()
  } finally {
    await active?.dispose()
    client.dispose()
    await removeTree(repo)
  }
})

it('distinguishes compact selections with the same substring but different selected lines', async () => {
  const { repo, git, run, init, classify } = await selectionRepo()
  try {
    const disk = `foo first\n${'ctx\n'.repeat(4)}`
    const headSha = await init('app.ts', disk)
    const stage = await run(['hash-object', '-w', '--stdin'], 'stage\n')
    await git('update-index', '--cacheinfo', `100644,${stage},app.ts`)
    const select = (line: string) => {
      const suffix = `${'x'.repeat(1050)}\n`.repeat(1000)
      const content = `${line}\n${'ctx\n'.repeat(4)}${suffix}`
      return classify({
        viewTarget: { kind: 'working-tree', headSha },
        dirtyBuffer: {
          kind: 'hunks',
          hunks: computeConservativeLineDiffHunks(disk, content),
          selectedLines: [line],
          contextBefore: '',
          contextAfter: 'ctx\nctx\nctx'
        }
      })
    }
    expect(await select('foo first')).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: headSha
    })
    expect(await select('foo other')).toMatchObject({
      anchorKind: 'uncommitted',
      baseCommitSha: headSha,
      originCommitSha: null,
      selectedLinesSha256: '560f380bd4e8d41b5bfba8233f7bf2938c6fa36b6437947deed6195f870e9b3e'
    })
  } finally {
    await removeTree(repo)
  }
})

it('allows a null mutable HEAD for an unborn checkout and restricts reanchor proofs to index selections', async () => {
  const { repo, git, classify } = await selectionRepo()
  try {
    await git('init', '-q')
    await writeFile(join(repo, 'app.ts'), 'foo\n')
    await git('add', '--', 'app.ts')
    const oid = await git('rev-parse', ':0:app.ts')
    const viewTarget = { kind: 'index', headSha: null }
    expect(await classify({ viewTarget, expectedIndexOid: oid })).toMatchObject({
      anchorKind: 'uncommitted',
      baseCommitSha: null
    })
    const request = {
      worktree: 'fixture',
      anchorId: 'first',
      filePath: 'app.ts',
      viewTarget,
      range: { startLine: 1, startCol: 1, endLine: 1, endCol: 4 },
      selectedRawText: 'foo'
    }
    expect(InlineChatReanchorParams.parse(request)).toEqual(request)
    for (const proof of [oid, 'a'.repeat(64)]) {
      expect(
        InlineChatReanchorParams.parse({ ...request, expectedIndexOid: proof }).expectedIndexOid
      ).toBe(proof)
    }
    for (const proof of [null, '', 'f'.repeat(41), 'Z'.repeat(40)]) {
      expect(
        InlineChatReanchorParams.safeParse({ ...request, expectedIndexOid: proof }).success
      ).toBe(false)
    }
    expect(
      InlineChatReanchorParams.safeParse({
        ...request,
        viewTarget: { kind: 'working-tree', headSha: null },
        expectedIndexOid: oid
      }).success
    ).toBe(false)
  } finally {
    await removeTree(repo)
  }
})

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
