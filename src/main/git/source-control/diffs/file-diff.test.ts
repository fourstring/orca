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
  const classify = async (request: Record<string, unknown>) => {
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
  const commit = async (path: string, content: string, msg = 'next') => {
    await writeFile(join(repo, path), content)
    await git('add', '--', path)
    await git('-c', 'core.hooksPath=.git/hooks', 'commit', '-qm', msg)
    return git('rev-parse', 'HEAD')
  }
  const commitEmptyIn = (dir: string, msg: string) =>
    git(
      '-C',
      dir,
      ...'-c user.name=Fixture -c user.email=test@example.invalid -c commit.gpgsign=false commit --allow-empty -qm'.split(
        ' '
      ),
      msg
    )
  const init = async (path: string, content: string) => {
    await git('init', '-q')
    await git('config', 'core.autocrlf', 'false')
    await git('config', 'user.name', 'Fixture')
    await git('config', 'user.email', 'fixture@example.invalid')
    await git('config', 'commit.gpgsign', 'false')
    return commit(path, content, 'base')
  }
  const stageBlob = async (path: string, content: string) => {
    const oid = await run(['hash-object', '-w', '--stdin'], content)
    await git('update-index', '--cacheinfo', `100644,${oid},${path}`)
    return oid
  }
  const openServiceDb = async (name: string, commitSha: string, sessionId = 'old-session') => {
    const dbPath = join(repo, '.git', name)
    const client = createInProcessInlineChatDbWorkerClient()
    const makeService = () =>
      new InlineChatService({
        runtime: makeLocalInlineChatRuntime(repo, 'git'),
        dbPath,
        dbWorkerClient: client,
        domainDbPath: null,
        getHost: () => null,
        subscribeHostChanged: () => () => {}
      })
    const prior = await classify({
      viewTarget: { kind: 'commit', commitSha },
      selectedRawText: 'old'
    })
    const seed = await client.openDatabase(dbPath)
    const created = await seed.createAnchorAndThread(prior, {
      sessionId,
      forkKind: 'root',
      originWorkspaceId: `git::${repo}`,
      originWorktreeIdentityKey: 'wt2:local:git-1'
    })
    const anchorId = created.anchor.id
    const before = await seed.getAnchorWithDetails(anchorId)
    await seed.close()
    const readReopened = async () => {
      const db = await client.openDatabase(dbPath, { fileMustExist: true })
      const details = await db.getAnchorWithDetails(anchorId)
      const thread = await db.getThreadBySessionId(sessionId)
      await db.close()
      return { details, thread }
    }
    const withService = async <T>(fn: (svc: InlineChatService) => Promise<T>) => {
      const svc = makeService()
      try {
        return await fn(svc)
      } finally {
        await svc.dispose()
      }
    }
    return { dbPath, client, makeService, withService, created, anchorId, before, readReopened }
  }
  return { repo, git, run, classify, init, commit, commitEmptyIn, stageBlob, openServiceDb }
}

const otherDigest = 'c76d2cde1e2adde300f6a21a501a6cfbbdb7926a0bb1ab623ad151a2190b0304'
const fooHash = '560f380bd4e8d41b5bfba8233f7bf2938c6fa36b6437947deed6195f870e9b3e'
const bomHeaderHash = 'b0de6f70df70c1654a88f9cc0c27f9c79d0ba8ae714860ff0ddf231cad0e1d00'
const bomDigest = '6f8efea66b21fd36ee7c2df6c4d3c64bb02bdfdcda060574aa2a3312050b9a9d'
const strippedBomDigest = 'efe0384e99ff2effe1c7d102ba4b0adc654c279b23e6d90c52cb149007ca6cf2'
const crLinesDigest = '42c26c58a21f02e3b8fef77b6be78d60ecc8eef5cabaadce7ea3db68ffd31159'
const lfLinesDigest = 'a99c0b97320aa58b46c14069ebe22ccb36f60bc7ea9ccef970cb8531b91d7e5b'

it.each(['disk', 'textconv', 'smudge'] as const)(
  'rejects unseen %s bytes before create or durable reanchor',
  async (mode) => {
    const { repo, git, init, commit, stageBlob, classify, openServiceDb } = await selectionRepo()
    const filePath = 'app.ts'
    const disk = join(repo, filePath)
    let client: ReturnType<typeof createInProcessInlineChatDbWorkerClient> | undefined
    try {
      const original = await init(filePath, 'old\n')
      const db = await openServiceDb('content.db', original)
      client = db.client
      const { created, anchorId, before } = db
      const transformed = mode !== 'disk'
      const headText = transformed ? 'foo stable\nfoo first\n' : 'foo first\n'
      const headSha = await commit(filePath, headText)
      const oid = await stageBlob(filePath, transformed ? 'foo stable\nfoo other\n' : 'stage\n')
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
      await db.withService(async (svc) => {
        await expect(
          svc.create(InlineChatCreateParams.parse({ ...request, agent: 'codex' }))
        ).rejects.toThrow(/content has changed/)
        await expect(svc.reanchor(reanchor)).rejects.toThrow(/content has changed/)
      })
      const check = await db.readReopened()
      expect(check.details).toEqual(before)
      expect(check.thread).toEqual(created.thread)
      if (transformed) {
        const raw = {
          ...request,
          expectedContentSha256: crLinesDigest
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
        await db.withService((svc) => svc.reanchor(reanchor))
        const updated = (await db.readReopened()).details
        expect(updated?.anchor).toMatchObject({
          anchorKind: 'uncommitted',
          baseCommitSha: headSha,
          selectedLinesSha256: fooHash
        })
        expect(updated?.anchor.reanchoredHistory).toHaveLength(1)
      }
    } finally {
      client?.dispose()
      await removeTree(repo)
    }
  }
)

it('rejects bare-CR blobs, CR-to-LF drivers, and LF-to-CR swaps while preserving UTF-8 BOM proofs', async () => {
  const { repo, git, init, commit, stageBlob, classify, openServiceDb } = await selectionRepo()
  const disk = join(repo, 'app.ts')
  let db: Awaited<ReturnType<typeof openServiceDb>> | undefined
  try {
    db = await openServiceDb('cr-bom-guard.db', await init('app.ts', 'old\n'))
    const crHead = await commit('app.ts', 'foo stable\rfoo first\n', 'cr')
    const crOid = await stageBlob('app.ts', 'foo stable\rfoo other\n')
    await writeFile(disk, 'bar\n')
    const readDiff = (staged: boolean) => getDiff(repo, 'app.ts', staged)
    expect((await readDiff(true)).modifiedContent).toBe('foo stable\rfoo other\n')
    expect((await readDiff(false)).originalContent).toBe('foo stable\rfoo other\n')
    const base = { filePath: 'app.ts', worktree: `git::${repo}`, selectedRawText: 'foo' }
    const [r1, r2, hdr] = [
      { startLine: 1, startCol: 1, endLine: 1, endCol: 4 },
      { startLine: 2, startCol: 1, endLine: 2, endCol: 4 },
      { startLine: 1, startCol: 1, endLine: 1, endCol: 7 }
    ]
    const crReq = {
      ...base,
      range: r2,
      viewTarget: { kind: 'index' as const, headSha: crHead },
      expectedIndexOid: crOid,
      expectedContentSha256: crLinesDigest
    }
    await db.withService(async (svc) => {
      const refuse = async (req: Record<string, unknown>, pattern: RegExp) => {
        const c = InlineChatCreateParams.parse({ ...req, agent: 'codex' })
        const r = InlineChatReanchorParams.parse({ ...req, anchorId: db!.anchorId })
        await expect(svc.create(c)).rejects.toThrow(pattern)
        await expect(svc.reanchor(r)).rejects.toThrow(pattern)
      }
      await refuse(crReq, /content has changed/)
      await refuse({ ...crReq, expectedContentSha256: undefined }, /exceeds file line count \(1\)/)
      await git('config', 'diff.line.textconv', "sed 's/\\r/\\n/g'")
      await git('config', 'filter.line.smudge', "sed 's/\\r/\\n/g'")
      await writeFile(join(repo, '.git', 'info', 'attributes'), 'app.ts diff=line filter=line\n')
      const [stagedCr, unstagedCr] = [await readDiff(true), await readDiff(false)]
      expect(stagedCr).toMatchObject({
        modifiedContent: 'foo stable\nfoo other\n',
        originalTransformed: true
      })
      expect(unstagedCr.originalContent).toBe('foo stable\nfoo other\n')
      expect([stagedCr.indexOid, unstagedCr.indexOid]).toEqual([undefined, undefined])
      await refuse(crReq, /content has changed/)
      await writeFile(join(repo, '.git', 'info', 'attributes'), '')
      const lfHead = await commit('app.ts', 'foo other\nbar\n', 'lf')
      await stageBlob('app.ts', 'stage\n')
      await writeFile(disk, 'foo other\rbar\n')
      const diskReq = {
        ...base,
        range: r1,
        viewTarget: { kind: 'working-tree' as const, headSha: lfHead },
        expectedContentSha256: lfLinesDigest
      }
      await refuse(diskReq, /content has changed/)
      await writeFile(disk, 'foo other\r\nbar\r\n')
      expect(await classify(diskReq)).toMatchObject({
        anchorKind: 'commit',
        originCommitSha: lfHead
      })
      const bomHead = await commit('app.ts', '\uFEFFheader\nfoo first\n', 'bom')
      const bomBody = '\uFEFFheader\nfoo other\n'
      const bomOid = await stageBlob('app.ts', bomBody)
      await writeFile(disk, bomBody)
      expect(await readDiff(true)).toMatchObject({
        originalContent: '\uFEFFheader\nfoo first\n',
        modifiedContent: bomBody,
        indexOid: bomOid
      })
      const targets = [
        { viewTarget: { kind: 'index' as const, headSha: bomHead }, expectedIndexOid: bomOid },
        { viewTarget: { kind: 'working-tree' as const, headSha: bomHead } }
      ]
      for (const t of targets) {
        await refuse(
          { ...base, ...t, range: r2, expectedContentSha256: strippedBomDigest },
          /content has changed/
        )
        expect(await classify({ ...t, range: r2, expectedContentSha256: bomDigest })).toMatchObject(
          { anchorKind: 'uncommitted', startLine: 2, endLine: 2, selectedLinesSha256: fooHash }
        )
        const h1 = { ...t, range: hdr, selectedRawText: 'header', expectedContentSha256: bomDigest }
        expect(await classify(h1)).toMatchObject({
          anchorKind: 'commit',
          originCommitSha: bomHead,
          ...hdr,
          selectedLinesSha256: bomHeaderHash
        })
        await expect(
          classify({ ...h1, range: { startLine: 1, startCol: 2, endLine: 1, endCol: 8 } })
        ).rejects.toThrow(/selection has changed/)
      }
    })
    expect(await db.readReopened()).toEqual({ details: db.before, thread: db.created.thread })
    const bomHead = await git('rev-parse', 'HEAD')
    const bomWt = { viewTarget: { kind: 'working-tree' as const, headSha: bomHead }, range: r2 }
    await db.withService((svc) =>
      svc.reanchor(
        InlineChatReanchorParams.parse({
          ...base,
          ...bomWt,
          anchorId: db!.anchorId,
          expectedContentSha256: bomDigest
        })
      )
    )
    const reopened = await db.readReopened()
    expect(reopened.details?.anchor).toMatchObject({
      anchorKind: 'uncommitted',
      startLine: 2,
      endLine: 2,
      selectedLinesSha256: fooHash
    })
    expect(reopened.details?.anchor.reanchoredHistory).toHaveLength(1)
    expect(reopened.thread).toEqual(db.created.thread)
    await writeFile(disk, '\uFEFFheader\nfoo edited\n')
    await expect(classify({ ...bomWt, expectedContentSha256: bomDigest })).rejects.toThrow(
      /content has changed/
    )
  } finally {
    db?.client.dispose()
    await removeTree(repo)
  }
})

it('qualifies the mutable file HEAD by the inner repository, then rejects actual submodule drift', async () => {
  const parent = await selectionRepo()
  const inner = await selectionRepo()
  try {
    const child = await inner.init('app.ts', 'foo first\n')
    await parent.init('parent.ts', 'parent\n')
    const root = 'libs/sub'
    const add = ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', '--', inner.repo]
    await parent.run([...add, root])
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
    await parent.commitEmptyIn(root, 'advance child')
    await expect(parent.classify(request)).rejects.toThrow(/HEAD has changed/)
  } finally {
    await removeTree(parent.repo)
    await removeTree(inner.repo)
  }
})

it('leaves SQLite history and the root session intact on stale HEAD or stale stage-zero reanchor', async () => {
  const { repo, git, run, classify, init, openServiceDb } = await selectionRepo()
  let active: InlineChatService | undefined
  let client: ReturnType<typeof createInProcessInlineChatDbWorkerClient> | undefined
  try {
    const headSha = await init('app.ts', 'old\n')
    const prior = { kind: 'commit', commitSha: headSha }
    const clean = { kind: 'working-tree', headSha }
    const db = await openServiceDb('selection.db', headSha, 'selection-session')
    client = db.client
    const { dbPath, makeService: service, created, anchorId, before } = db
    expect(before?.threads).toEqual([created.thread])
    expect(before?.anchor.reanchoredHistory).toEqual([])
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
    const params = (selection: Record<string, unknown>) =>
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
      const reopened = await db.readReopened()
      expect(reopened.details).toEqual(before)
      expect(reopened.thread).toEqual(created.thread)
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
    client?.dispose()
    await removeTree(repo)
  }
})

it('distinguishes compact selections with the same substring but different selected lines', async () => {
  const { repo, stageBlob, init, classify } = await selectionRepo()
  try {
    const disk = `foo first\n${'ctx\n'.repeat(4)}`
    const headSha = await init('app.ts', disk)
    await stageBlob('app.ts', 'stage\n')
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
  const { repo, init, commit, stageBlob } = await selectionRepo()
  const file = join(repo, 'app.ts')
  try {
    await init('app.ts', 'old\n')
    const first = await getStatus(repo)
    const nextHead = await commit('app.ts', 'next\n')
    expect(first.head).not.toBe(nextHead)
    const foo = await stageBlob('app.ts', 'foo\n')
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
    const baz = await stageBlob('app.ts', 'baz\n')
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
  const { repo, git, init } = await selectionRepo()
  const original = 'a'.repeat(3_100_000)
  try {
    await init('old.ts', original)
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
