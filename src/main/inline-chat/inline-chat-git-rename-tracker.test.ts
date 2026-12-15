import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  agentSessionProviderHandleKey,
  codexProviderHandle
} from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { r14CorruptTabExprs } from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import { GitCommandTimeoutError } from '../../shared/git/commands/git-command-timeout'
import { gitExecFileAsync, gitExecFileAsyncBuffer } from '../git/command-runner/git-exec-file'
import { invalidateGitStatusReads } from '../git/source-control/git-read-cache-invalidation'
import SyncDatabase from '../sqlite/sync-database'
import { disposeSharedInlineChatDbWorkerClient } from './db-worker/inline-chat-db-worker-client'
import {
  buildInlineChatDbWorkerBundle,
  resetBundledSharedInlineChatWorker,
  spawnBundledInlineChatDbWorkerClient
} from './db-worker/inline-chat-db-worker.test-fixture'
import {
  makeEncodedCodexInlineOwner,
  R4_CODEX_ID,
  seedDomainDb
} from './inline-chat-lifecycle-maintenance.test-fixture'
import type { InlineChatGitCommandOptions } from './inline-chat-anchor-resolver'
import {
  isInlineChatTranscriptProtected,
  readInlineChatProviderHandleIndex
} from './inline-chat-provider-handle-index'
import {
  extractPass1Lineage,
  hasGitRenameLimitWarning,
  parseGitLogNameStatusZ
} from './inline-chat-git-rename-parsing'
import {
  createRenameConcurrencyLimiter,
  mapWithConcurrency
} from './inline-chat-git-rename-concurrency'
import { createInlineChatGitRenameTracker } from './inline-chat-git-rename-tracker'
import {
  anchoredIds,
  anchoredLine,
  cleanupRenameTrackerAfterAll,
  cleanupRenameTrackerAfterEach,
  expectNoAnchors,
  expectOnlyAnchored,
  GIT_AVAILABLE,
  makeDb,
  runGit,
  runRealCodexSweepShouldDelete,
  setupRepo,
  withR14TabStore
} from './inline-chat-git-rename-tracker.test-fixture'

const describeWithGit = GIT_AVAILABLE ? describe : describe.skip

afterEach(cleanupRenameTrackerAfterEach)
afterAll(cleanupRenameTrackerAfterAll)

describeWithGit('Pass 1 multi-hop rename discovery & special filenames', () => {
  it('resolves multi-hop renames across spaces, leading dashes, colons, UTF-8, and diff.renames=false', async () => {
    const r = await setupRepo({ 'a.ts': 'alpha\ntarget-anchor\ngamma\ndelta\n' }, 'c1: add a.ts')
    runGit(['config', 'diff.renames', 'false'], r.repoDir)
    const anchorId = await r.anchor('a.ts', r.headSha, 2, 'target-anchor')

    mkdirSync(join(r.repoDir, 'dir with space'), { recursive: true })
    r.mv('a.ts', 'dir with space/sub b.ts', 'c2')
    r.commit({ 'dir with space/sub b.ts': 'h1\nh2\nalpha\ntarget-anchor\ngamma\ndelta\n' }, 'c3')
    r.mv('dir with space/sub b.ts', 'dir with space/-c 日本語.ts', 'c4')
    const c5 = r.commit(
      { 'dir with space/-c 日本語.ts': 'h0\nh1\nh2\nalpha\ntarget-anchor\ngamma\ndelta\n' },
      'c5'
    )

    const resolved = await r.resolve('dir with space/-c 日本語.ts', c5)
    expect(resolved.renameLookupTimedOut).toBe(false)
    expect(resolved.renameLimitExceeded).toBe(false)
    expectOnlyAnchored(resolved, [anchorId])
    expect(resolved.anchored[0]).toMatchObject({
      anchorId,
      isFromHistoricalCommit: true,
      originCommitSubject: 'c1: add a.ts',
      resolution: anchoredLine(5, 'target-anchor'.length)
    })

    // Colon + leading-dash rename directly in Git object store (validates --literal-pathspecs on Windows NTFS too).
    const makeTreeCommit = (fileName: string, content: string, parent?: string) => {
      const blob = runGit(['hash-object', '-w', '--stdin'], r.repoDir, content)
      const subTree = runGit(['mktree', '-z'], r.repoDir, `100644 blob ${blob}\t${fileName}\0`)
      const rootTree = runGit(['mktree'], r.repoDir, `040000 tree ${subTree}\tdir\n`)
      return runGit(
        ['commit-tree', rootTree, ...(parent ? ['-p', parent] : []), '-m', `commit ${fileName}`],
        r.repoDir
      )
    }
    const colonC1 = makeTreeCommit(':old-name.ts', 'l1\ncolon-anchor\nl3\nl4\n')
    const colonC2 = makeTreeCommit('-new:name.ts', 'top\nl1\ncolon-anchor\nl3\nl4\n', colonC1)
    const colonId = await r.anchor('dir/:old-name.ts', colonC1, 2, 'colon-anchor')
    const colonRes = await r.resolve('dir/-new:name.ts', colonC2)
    expect(colonRes.anchored).toHaveLength(1)
    expect(colonRes.anchored[0]).toMatchObject({
      anchorId: colonId,
      resolution: anchoredLine(3, 'colon-anchor'.length)
    })

    const sha = 'a'.repeat(40)
    const parsed = parseGitLogNameStatusZ(
      `COMMIT:${sha}\0\nR095\0-old "q"\t:x.ts\0new 'u' 日本語.ts\0`
    )
    expect(parsed).toEqual([
      {
        commitSha: sha,
        parentShas: [],
        changes: [
          {
            kind: 'rename',
            statusCode: 'R095',
            oldPath: '-old "q"\t:x.ts',
            newPath: "new 'u' 日本語.ts"
          }
        ]
      }
    ])

    // Duplicate `-m` merge headers (Git 2.25-2.30) must keep only the first-parent diff.
    const mSha = 'b'.repeat(40)
    const p1Sha = 'c'.repeat(40)
    const p2Sha = 'd'.repeat(40)
    const dupMerge = parseGitLogNameStatusZ(
      `COMMIT:${mSha} ${p1Sha} ${p2Sha}\0\nR100\0a.ts\0b.ts\0COMMIT:${mSha} ${p1Sha} ${p2Sha}\0\nR100\0side.ts\0a.ts\0`
    )
    expect(extractPass1Lineage(dupMerge, 'b.ts')).toEqual({
      historicalPaths: ['a.ts'],
      renameSteps: [
        { commitSha: mSha, edgeParentSha: p1Sha, isMerge: true, oldPath: 'a.ts', newPath: 'b.ts' }
      ],
      birth: null
    })
  })
})

describeWithGit('Pass 2 non-first-parent merge rename fallback', () => {
  it('discovers multi-hop side-branch merge renames via Pass 2b and deep (>20 commits) merges via Pass 2a', async () => {
    const r = await setupRepo({ 'keep.ts': 'k1\n' }, 'init')

    // Branch 1: cumulative diff f1->m2 drops below 50% AND --follow --first-parent sees only `A merged.ts`.
    const block = (h: string, t: string) =>
      `${[1, 2, 3, 4].map((n) => `l${n}-${h}`).join('\n')}\nl5-s\nkeep-anchor-line\nl7-s\n${[8, 9, 10, 11].map((n) => `l${n}-${t}`).join('\n')}\nl12-s\n`
    const hopId = await r.onBranch('feature-multihop', async () => {
      const id = await r.commitAnchor('old.ts', block('alpha', 'alpha'), 'keep-anchor-line', 6)
      runGit(['mv', 'old.ts', 'mid.ts'], r.repoDir)
      r.commit({ 'mid.ts': block('beta-changed', 'alpha') }, 'f2')
      runGit(['mv', 'mid.ts', 'merged.ts'], r.repoDir)
      r.commit(
        { 'merged.ts': `top-inserted-line\n${block('beta-changed', 'gamma-changed')}` },
        'f3'
      )
      return id
    })
    r.commit({ 'keep.ts': 'k1\nk2\n' }, 'm1')
    const mergedRes = await r.resolve('merged.ts', r.merge('feature-multihop', 'm2'))
    expect(mergedRes.anchored).toHaveLength(1)
    expect(mergedRes.anchored[0]).toMatchObject({
      anchorId: hopId,
      resolution: anchoredLine(7, 'keep-anchor-line'.length)
    })

    // Branch 2: >pass2MaxCommitCount commits exercises Pass 2a pair-diff fallback with defensive gitconfig guards.
    const deepId = await r.onBranch('feature-deep', async () => {
      const id = await r.commitAnchor(
        'deep-old.ts',
        'd1\nd2\ndeep-anchor\nd4\nd5\n',
        'deep-anchor',
        3
      )
      runGit(['mv', 'deep-old.ts', 'deep-merged.ts'], r.repoDir)
      r.commit({ 'deep-merged.ts': 'pad\nd1\nd2\ndeep-anchor\nd4\nd5\n' }, 'd2')
      for (let i = 0; i < 3; i += 1) {
        r.commit({ 'deep-side.ts': `side-${i}\n` }, `deep-side-${i}`)
      }
      return id
    })
    r.commit({ 'keep.ts': 'k1\nk2\nk3\n', '.gitattributes': '*.ts diff=failconv\n' }, 'm3')
    let deepHead = r.merge('feature-deep', 'm4')
    for (let i = 0; i < 4; i += 1) {
      deepHead = r.commit({ 'keep.ts': `k-${i}\n` }, `filler-${i}`)
    }
    // Defensive gitconfig guards (alongside active diff.renames=false and log.follow=true isolation checks).
    runGit(['config', 'diff.external', 'false'], r.repoDir)
    runGit(['config', 'diff.failconv.textconv', 'false'], r.repoDir)
    runGit(['config', 'log.showSignature', 'true'], r.repoDir)

    const boundedTracker = createInlineChatGitRenameTracker({ pass2MaxCommitCount: 2 })
    try {
      const deepRes = await r.resolve('deep-merged.ts', deepHead, {
        hooks: { discoverRenamedPaths: boundedTracker.discoverRenamedPaths }
      })
      expect(deepRes.anchored).toHaveLength(1)
      expect(deepRes.anchored[0]).toMatchObject({
        anchorId: deepId,
        resolution: anchoredLine(4, 'deep-anchor'.length)
      })
    } finally {
      boundedTracker.dispose()
    }
  })

  it('preserves pre-merge anchors on routine 3-way merges (P0-1) and branch anchors after feature mv + --no-ff merge (P0-2)', async () => {
    const r = await setupRepo({ 'other.ts': 'o0\n' }, 'c0: root')
    const c1Id = await r.commitAnchor('a.ts', 'l1\nl2\nmid-anchor\nl4\nl5\n', 'mid-anchor', 3)
    const b1Id = await r.onBranch('branch-3way', () =>
      r.commitAnchor('a.ts', 'l1-branch\nl2\nmid-anchor\nl4\nl5\n', 'l1-branch', 1)
    )
    const m1Id = await r.commitAnchor('a.ts', 'l1\nl2\nmid-anchor\nl4\nl5-main\n', 'l5-main', 5)
    expectOnlyAnchored(await r.resolve('a.ts', r.merge('branch-3way')), [c1Id, b1Id, m1Id])

    // P0-2: feature branch does git mv a.ts -> b.ts, creates anchor on b.ts, then --no-ff merges into main.
    const f2Id = await r.onBranch('feat-mv-b', () => {
      r.mv('a.ts', 'b.ts')
      return r.commitAnchor(
        'b.ts',
        'l1-branch\nl2\nmid-anchor\nl4\nl5-main\nbranch-b-anchor\n',
        'branch-b-anchor',
        6
      )
    })
    r.commit({ 'other.ts': 'o1\n' }, 'm3')
    expectOnlyAnchored(await r.resolve('b.ts', r.merge('feat-mv-b', 'm4')), [
      c1Id,
      b1Id,
      m1Id,
      f2Id
    ])
  })
})

describeWithGit('Recreated-filename deduplication & reverse leakage protection', () => {
  it('keeps git-mv anchor on b.ts, excludes it from recreated a.ts, keeps post-recreation anchors, and blocks reverse leakage onto b.ts', async () => {
    const r = await setupRepo({ 'a.ts': 'old1\nold-anchor\nold3\nold4\n', 'other.ts': 'o1\n' })
    const oldId = await r.anchor('a.ts', r.headSha, 2, 'old-anchor')
    r.mv('a.ts', 'b.ts')
    const c3 = r.commit({ 'a.ts': 'brand-new-1\nnew-anchor-c3\nbrand-new-3\n' }, 'c3')
    const newC3Id = await r.anchor('a.ts', c3, 2, 'new-anchor-c3')
    const c4 = r.commit(
      {
        'a.ts': 'top\nbrand-new-1\nnew-anchor-c3\nbrand-new-3\nnew-anchor-c4\n',
        'b.ts': 'btop\nold1\nold-anchor\nold3\nold4\n'
      },
      'c4'
    )
    const newC4Id = await r.anchor('a.ts', c4, 5, 'new-anchor-c4')

    const bResolved = await r.resolve('b.ts', c4)
    expectOnlyAnchored(bResolved, [oldId])
    expect(bResolved.anchored[0]?.resolution).toEqual(anchoredLine(3, 'old-anchor'.length))
    const aResolved = await r.resolve('a.ts', c4)
    expectOnlyAnchored(aResolved, [newC3Id, newC4Id])
    expect(aResolved.anchored.find((a) => a.anchorId === newC3Id)?.resolution).toEqual(
      anchoredLine(3, 'new-anchor-c3'.length)
    )
  })

  it('handles C100 recreate, git rm+revert/rewrite, round-trip a->b->a, PR mv+recreate, and squash-merge tracking (P1-4, P2-1)', async () => {
    const r = await setupRepo({ 'base.ts': 'base\n' }, 'root')

    // 1. Identical-content recreation after git mv (C100 z.ts -> y.ts).
    const oldYId = await r.commitAnchor('y.ts', 'id1\nid-anchor\nid3\nid4\n', 'id-anchor')
    r.mv('y.ts', 'z.ts')
    const y3 = r.commit({ 'y.ts': 'id1\nid-anchor\nid3\nid4\n' }, 'y3')
    expectOnlyAnchored(await r.resolve('z.ts', y3), [oldYId])
    expectNoAnchors(await r.resolve('y.ts', y3))

    // 2. P1-1: git rm + git revert stays anchored; git rm + rewrite stays visible in unanchored.
    const revId = await r.commitAnchor('rev.ts', 'r1\nrev-anchor\nr3\n', 'rev-anchor')
    runGit(['rm', 'rev.ts'], r.repoDir)
    runGit(['commit', '-m', 'rev2'], r.repoDir)
    runGit(['revert', '--no-edit', runGit(['rev-parse', 'HEAD'], r.repoDir)], r.repoDir)
    expect(
      anchoredIds(await r.resolve('rev.ts', runGit(['rev-parse', 'HEAD'], r.repoDir)))
    ).toEqual([revId])

    const oldDId = await r.commitAnchor('d.ts', 'd-old-1\nd-old-anchor\nd-old-3\n', 'd-old-anchor')
    const sibDId = await r.onBranch('sibling-d', () =>
      r.commitAnchor('d.ts', 'd-old-1\nd-sibling-anchor\nd-old-3\n', 'd-sibling-anchor')
    )
    runGit(['rm', 'd.ts'], r.repoDir)
    runGit(['commit', '-m', 'd2'], r.repoDir)
    const d3 = r.commit({ 'd.ts': 'd-fresh-1\nd-fresh-2\n' }, 'd3')
    const dDefault = await r.resolve('d.ts', d3)
    expect(dDefault.anchored).toHaveLength(0)
    expect(dDefault.unanchored.map((a) => a.anchorId)).toEqual([oldDId])
    expect(dDefault.hasHiddenNonAncestorUnanchored).toBe(true)
    const dWithSib = await r.resolve('d.ts', d3, { includeNonAncestorUnanchored: true })
    expect(dWithSib.unanchored.map((a) => a.anchorId).sort()).toEqual([oldDId, sibDId].sort())

    // 3. Round-trip rename `rt.ts -> tmp.ts -> rt.ts`: original anchor stays anchored.
    const rtId = await r.commitAnchor('rt.ts', 'r1\nrt-anchor\nr3\nr4\n', 'rt-anchor')
    r.mv('rt.ts', 'tmp.ts')
    runGit(['mv', 'tmp.ts', 'rt.ts'], r.repoDir)
    const rt3 = r.commit({ 'rt.ts': 'pad\nr1\nrt-anchor\nr3\nr4\n' }, 'rt3')
    const rtResolved = await r.resolve('rt.ts', rt3)
    expect(anchoredIds(rtResolved)).toEqual([rtId])
    expect(rtResolved.anchored[0]?.resolution).toEqual(anchoredLine(3, 'rt-anchor'.length))

    // 4. P1-3: PR branch does git mv pr-a.ts -> pr-b.ts AND recreates pr-a.ts, merged via --no-ff.
    const prOldId = await r.commitAnchor('pr-a.ts', 'p1\npr-old-anchor\np3\np4\n', 'pr-old-anchor')
    const prNewId = await r.onBranch('pr-mv-recreate', () => {
      r.mv('pr-a.ts', 'pr-b.ts')
      return r.commitAnchor('pr-a.ts', 'n1\npr-new-anchor\nn3\n', 'pr-new-anchor')
    })
    r.commit({ 'base.ts': 'base2\n' }, 'main advance')
    const prMerged = r.merge('pr-mv-recreate')
    expectOnlyAnchored(await r.resolve('pr-b.ts', prMerged), [prOldId])
    expectOnlyAnchored(await r.resolve('pr-a.ts', prMerged), [prNewId])

    // 5. P1-4 & P2-1: squash-merged anchor with pre-mv, post-mv, and post-recreate rename tracking.
    const sqId = await r.onBranch('feat-squash', () =>
      r.commitAnchor('sq.ts', 's1\nsq-anchor\ns3\ns4\n', 'sq-anchor')
    )
    const mainSq = r.commit({ 'sq.ts': 's1\nsq-anchor\ns3\ns4\n' }, 'squash-merge')
    await r.upsertTrack(sqId, mainSq, 'sq.ts')
    const mainSqMoved = r.mv('sq.ts', 'sq-moved.ts')
    const mainSqRecreated = r.commit({ 'sq.ts': 'fresh1\nfresh2\n' }, 'sq3')

    expectOnlyAnchored(await r.resolve('sq-moved.ts', mainSqRecreated), [sqId])
    expectNoAnchors(await r.resolve('sq.ts', mainSqRecreated), true)

    await r.upsertTrack(sqId, mainSqMoved, 'sq-moved.ts')
    expectNoAnchors(await r.resolve('sq.ts', mainSqRecreated), true)

    const newSqId = await r.anchor('sq.ts', mainSqRecreated, 2, 'fresh2')
    const mainSqRenamed = r.mv('sq.ts', 'sq-recreated-renamed.ts')
    const sqRenamed = await r.resolve('sq-recreated-renamed.ts', mainSqRenamed)
    expectOnlyAnchored(sqRenamed, [newSqId])
    expect(sqRenamed.hasHiddenNonAncestorUnanchored).toBe(false)
    expectOnlyAnchored(await r.resolve('sq-moved.ts', mainSqRenamed), [sqId])
  })

  it('handles Round 2 fixes: concurrent main anchor, log.follow=true isolation, and per-parent multi-parent merges', async () => {
    const db = await makeDb()
    const conc = await setupRepo(
      { 'conc-a.ts': 'ca1\nconc-main-anchor\nca3\nca4\n', 'base.ts': 'b0\n' },
      'c1',
      db
    )
    const concPrId = await conc.onBranch('pr-conc-mv', () => {
      conc.mv('conc-a.ts', 'conc-b.ts')
      return conc.commitAnchor('conc-a.ts', 'fresh1\nconc-pr-anchor\nfresh3\n', 'conc-pr-anchor')
    })
    const concM1 = conc.commit({ 'base.ts': 'b1\n' })
    const concMainId = await conc.anchor('conc-a.ts', concM1, 2, 'conc-main-anchor')
    const concM2 = conc.merge('pr-conc-mv')
    const concB = await conc.resolve('conc-b.ts', concM2)
    expectOnlyAnchored(concB, [concMainId])
    expect(concB.anchored[0]?.resolution).toEqual(anchoredLine(2, 'conc-main-anchor'.length))
    expectOnlyAnchored(await conc.resolve('conc-a.ts', concM2), [concPrId])

    // Round 2 P1-2: git config log.follow true MUST NOT break mv a->b + mv c->a or C100 recreate dedup.
    const follow = await setupRepo({ 'root.ts': 'r0\n' }, 'root', db)
    runGit(['config', 'log.follow', 'true'], follow.repoDir)
    const fa1 = follow.commit({
      'a.ts': 'alpha-1\nold-a-anchor\nalpha-3\nalpha-4\n',
      'c.ts': 'charlie-1\nold-c-anchor\ncharlie-3\ncharlie-4\n'
    })
    const oldAId = await follow.anchor('a.ts', fa1, 2, 'old-a-anchor')
    const oldCId = await follow.anchor('c.ts', fa1, 2, 'old-c-anchor')
    follow.mv('a.ts', 'b.ts')
    const fa3 = follow.mv('c.ts', 'a.ts')
    expectOnlyAnchored(await follow.resolve('b.ts', fa3), [oldAId])
    expectOnlyAnchored(await follow.resolve('a.ts', fa3), [oldCId])

    const yText = 'id1\nfollow-c100-anchor\nid3\nid4\n'
    const oldFollowYId = await follow.commitAnchor('y.ts', yText, 'follow-c100-anchor')
    follow.mv('y.ts', 'z.ts')
    const fy3 = follow.commit({ 'y.ts': yText })
    expectOnlyAnchored(await follow.resolve('z.ts', fy3), [oldFollowYId])
    expectNoAnchors(await follow.resolve('y.ts', fy3))

    // Round 2 P2-2: multi-parent merge edges stay per-parent so parent-1 R a->b never leaks into parent-2 F2 (mv c->a).
    const m = await setupRepo(
      {
        'a.ts': 'alpha-1\nmerge-a-anchor\nalpha-3\nalpha-4\nalpha-5\n',
        'c.ts': 'charlie-1\nmerge-c-anchor\ncharlie-3\ncharlie-4\ncharlie-5\n',
        'keep.ts': 'k0\n'
      },
      'c1',
      db
    )
    const mergeAId = await m.anchor('a.ts', m.headSha, 2, 'merge-a-anchor')
    const mergeCId = await m.anchor('c.ts', m.headSha, 2, 'merge-c-anchor')
    await m.onBranch('pr-swap-chain', () => {
      m.mv('a.ts', 'b.ts')
      m.mv('c.ts', 'a.ts')
      m.mv('a.ts', 'd.ts')
    })
    m.commit({ 'keep.ts': 'k1\n' })
    const mergeM2 = m.merge('pr-swap-chain')
    const swapChain = await m.resolveWithPaths('b.ts', mergeM2)
    expect(swapChain.knownPaths.has('a.ts')).toBe(true)
    expect(swapChain.knownPaths.has('c.ts')).toBe(false)
    expectOnlyAnchored(swapChain.result, [mergeAId])
    expectOnlyAnchored(await m.resolve('d.ts', mergeM2), [mergeCId])

    const pairBase = m.commit({
      'p-a.ts': 'pa1\npair-a-anchor\npa3\npa4\n',
      'p-c.ts': 'pc1\npair-c-anchor\npc3\npc4\n'
    })
    const pairAId = await m.anchor('p-a.ts', pairBase, 2, 'pair-a-anchor')
    const pairCId = await m.anchor('p-c.ts', pairBase, 2, 'pair-c-anchor')
    await m.onBranch('pr-swap-pair', () => {
      m.mv('p-a.ts', 'p-b.ts')
      m.mv('p-c.ts', 'p-a.ts')
    })
    m.commit({ 'keep.ts': 'k2\n' })
    const pairM2 = m.merge('pr-swap-pair')
    const swapPair = await m.resolveWithPaths('p-b.ts', pairM2)
    expect(swapPair.knownPaths.has('p-a.ts')).toBe(true)
    expect(swapPair.knownPaths.has('p-c.ts')).toBe(false)
    expectOnlyAnchored(swapPair.result, [pairAId])
    expectOnlyAnchored(await m.resolve('p-a.ts', pairM2), [pairCId])
  })

  it('handles Round 3 fixes: PR-branch round-trip --no-ff (P1-1), PR recreate+rename a->a2 across --no-ff (P1-2), and GC-pruned squash origin (P2)', async () => {
    const db = await makeDb()
    const rt = await setupRepo(
      { 'a.ts': 'l1\nrt-pr-anchor\nl3\nl4\nl5\n', 'base.ts': 'b0\n' },
      'c1',
      db
    )
    const rtC1Id = await rt.anchor('a.ts', rt.headSha, 2, 'rt-pr-anchor')
    await rt.onBranch('pr-roundtrip', () => {
      rt.mv('a.ts', 'tmp.ts')
      rt.commit({ 'tmp.ts': 'top\nl1\nrt-pr-anchor\nl3\nl4\nl5\n' }, 'f2')
      rt.mv('tmp.ts', 'a.ts')
    })
    const rtM1Id = await rt.anchor('a.ts', rt.commit({ 'base.ts': 'b1\n' }), 2, 'rt-pr-anchor')
    const rtRes = await rt.resolve('a.ts', rt.merge('pr-roundtrip'))
    expectOnlyAnchored(rtRes, [rtC1Id, rtM1Id])
    for (const item of rtRes.anchored) {
      expect(item.resolution).toEqual(anchoredLine(3, 'rt-pr-anchor'.length))
    }

    // Round 3 P1-2(a): PR mv a->b + add new a -> merge --no-ff -> main mv a->a2.
    const ra = await setupRepo(
      { 'a.ts': 'old1\nra-old-anchor\nold3\nold4\n', 'base.ts': 'b0\n' },
      'c1',
      db
    )
    const raC1Id = await ra.anchor('a.ts', ra.headSha, 2, 'ra-old-anchor')
    const raF2Id = await ra.onBranch('pr-recreate-a', () => {
      ra.mv('a.ts', 'b.ts')
      return ra.commitAnchor('a.ts', 'new1\nra-new-anchor\nnew3\n', 'ra-new-anchor')
    })
    const raM1Id = await ra.anchor('a.ts', ra.commit({ 'base.ts': 'b1\n' }), 2, 'ra-old-anchor')
    ra.merge('pr-recreate-a')
    const raM3 = ra.mv('a.ts', 'a2.ts')
    expectOnlyAnchored(await ra.resolve('b.ts', raM3), [raC1Id, raM1Id])
    expectOnlyAnchored(await ra.resolve('a2.ts', raM3), [raF2Id])

    // Round 3 P1-2(b): PR mv pa->pb + add new pa + mv pa->pa2 -> merge --no-ff.
    const rbC1Id = await ra.commitAnchor('pa.ts', 'p1\nrb-old\np3\np4\n', 'rb-old')
    const rbF2Id = await ra.onBranch('pr-recreate-mv-pa2', async () => {
      ra.mv('pa.ts', 'pb.ts')
      const f2Id = await ra.commitAnchor('pa.ts', 'n1\nrb-new\nn3\n', 'rb-new')
      ra.mv('pa.ts', 'pa2.ts')
      return f2Id
    })
    const rbM1Id = await ra.anchor('pa.ts', ra.commit({ 'base.ts': 'b2\n' }), 2, 'rb-old')
    const rbM2 = ra.merge('pr-recreate-mv-pa2')
    expectOnlyAnchored(await ra.resolve('pb.ts', rbM2), [rbC1Id, rbM1Id])
    expectOnlyAnchored(await ra.resolve('pa2.ts', rbM2), [rbF2Id])

    // Round 3 P2: git gc --prune=now on squash-merged anchor whose trunk tracking advanced past mv.
    const gc = await setupRepo({ 'base.ts': 'b0\n' }, 'root', db)
    const { featSq, sqGcId } = await gc.onBranch('feat-sq-gc', async () => {
      const sha = gc.commit({ 'sq.ts': 's1\nsq-gc-anchor\ns3\ns4\n' }, 'feat-sq')
      return { featSq: sha, sqGcId: await gc.anchor('sq.ts', sha, 2, 'sq-gc-anchor') }
    })
    gc.commit({ 'sq.ts': 's1\nsq-gc-anchor\ns3\ns4\n' }, 'squash-merge')
    gc.mv('sq.ts', 'sq-moved.ts')
    const mainEdited = gc.commit({ 'sq-moved.ts': 'top\ns1\nsq-gc-anchor\ns3\ns4\n' }, 'edit')
    await gc.upsertTrack(sqGcId, mainEdited, 'sq-moved.ts', 3)
    runGit(['branch', '-D', 'feat-sq-gc'], gc.repoDir)
    runGit(['reflog', 'expire', '--expire=now', '--all'], gc.repoDir)
    runGit(['gc', '--prune=now'], gc.repoDir)
    expect(() => runGit(['cat-file', '-e', `${featSq}^{commit}`], gc.repoDir)).toThrow()
    const mainRecreated = gc.commit({ 'sq.ts': 'fresh1\nfresh2\n' }, 'recreate sq')
    expectOnlyAnchored(await gc.resolve('sq-moved.ts', mainRecreated), [sqGcId])
    expectNoAnchors(await gc.resolve('sq.ts', mainRecreated), true)
  })

  it('handles Round 4 fixes: historical round-trip + --no-ff mv (P1-1) and PR recreate/replace + round-trip in multi-file repos (P1-2)', async () => {
    const db = await makeDb()
    const ext = { 'other.ts': 'o1\nother-anchor\no3\n' }
    const ext2 = { 'other.ts': 'o1\nother-anchor\no3\no4\n' }

    // 1. Round 4 P1-1: historical round-trip C2(a->tmp) -> C3(tmp->a) -> M1(concurrent anchor) + PR F1(a->b) -> M2(merge --no-ff).
    const hrt = await setupRepo(
      { 'a.ts': 'l1\nhrt-c3\nhrt-m1\nl4\nl5\n', 'base.ts': 'b0\n' },
      'c1',
      db
    )
    hrt.mv('a.ts', 'tmp.ts')
    const hrtC3Id = await hrt.anchor('a.ts', hrt.mv('tmp.ts', 'a.ts'), 2, 'hrt-c3')
    await hrt.onBranch('pr-hist-rt-mv', () => hrt.mv('a.ts', 'b.ts'))
    const hrtM1Id = await hrt.anchor('a.ts', hrt.commit({ 'base.ts': 'b1\n' }), 3, 'hrt-m1')
    expectOnlyAnchored(await hrt.resolve('b.ts', hrt.merge('pr-hist-rt-mv')), [hrtC3Id, hrtM1Id])

    // 2. Round 4 P1-2(a): PR mv a->b + add a(F2) + round-trip a->tmp(F3) -> tmp->a(F4) + --no-ff merge M2 + M3(a->a2) with external anchor.
    const prt = await setupRepo(ext, 'c0', db)
    await prt.anchor('other.ts', prt.headSha, 2, 'other-anchor')
    const prtC1Id = await prt.commitAnchor('a.ts', 'old1\nprt-old\nold3\nold4\n', 'prt-old')
    const prtF2Id = await prt.onBranch('pr-recreate-rt', async () => {
      prt.mv('a.ts', 'b.ts')
      const f2Id = await prt.commitAnchor('a.ts', 'new1\nprt-new\nnew3\n', 'prt-new')
      prt.mv('a.ts', 'tmp.ts')
      prt.mv('tmp.ts', 'a.ts')
      return f2Id
    })
    const prtM1Id = await prt.anchor('a.ts', prt.commit(ext2), 2, 'prt-old')
    const prtM2 = prt.merge('pr-recreate-rt')
    expectOnlyAnchored(await prt.resolve('b.ts', prtM2), [prtC1Id, prtM1Id])
    expectOnlyAnchored(await prt.resolve('a.ts', prtM2), [prtF2Id])
    const prtM3 = prt.mv('a.ts', 'a2.ts')
    expectOnlyAnchored(await prt.resolve('b.ts', prtM3), [prtC1Id, prtM1Id])
    expectOnlyAnchored(await prt.resolve('a2.ts', prtM3), [prtF2Id])

    // 3. Round 4 P1-2(b): PR mv a->b + mv c->a(F2) + round-trip a->tmp->a + --no-ff merge M2 + M3(a->a2).
    const prc = await setupRepo({ ...ext, 'c.ts': 'c1\nprc-c\nc3\nc4\n' }, 'c0', db)
    await prc.anchor('other.ts', prc.headSha, 2, 'other-anchor')
    const prcC0CId = await prc.anchor('c.ts', prc.headSha, 2, 'prc-c')
    const prcC1AId = await prc.commitAnchor('a.ts', 'a1\nprc-old\na3\na4\n', 'prc-old')
    await prc.onBranch('pr-replace-rt', () => {
      prc.mv('a.ts', 'b.ts')
      prc.mv('c.ts', 'a.ts')
      prc.mv('a.ts', 'tmp.ts')
      prc.mv('tmp.ts', 'a.ts')
    })
    const prcM1AId = await prc.anchor('a.ts', prc.commit(ext2), 2, 'prc-old')
    const prcM2 = prc.merge('pr-replace-rt')
    expectOnlyAnchored(await prc.resolve('b.ts', prcM2), [prcC1AId, prcM1AId])
    expectOnlyAnchored(await prc.resolve('a.ts', prcM2), [prcC0CId])
    const prcM3 = prc.mv('a.ts', 'a2.ts')
    expectOnlyAnchored(await prc.resolve('b.ts', prcM3), [prcC1AId, prcM1AId])
    expectOnlyAnchored(await prc.resolve('a2.ts', prcM3), [prcC0CId])

    // 4. Round 4 P1-2(c): non-root true round-trip without recreation still keeps C1 and concurrent M1 anchors.
    const trt = await setupRepo(ext, 'c0', db)
    await trt.anchor('other.ts', trt.headSha, 2, 'other-anchor')
    const trtC1Id = await trt.commitAnchor('a.ts', 'l1\ntrt-a\nl3\nl4\nl5\n', 'trt-a')
    await trt.onBranch('pr-true-rt', () => {
      trt.mv('a.ts', 'tmp.ts')
      trt.commit({ 'tmp.ts': 'top\nl1\ntrt-a\nl3\nl4\nl5\n' })
      trt.mv('tmp.ts', 'a.ts')
    })
    const trtM1Id = await trt.anchor('a.ts', trt.commit(ext2), 2, 'trt-a')
    expectOnlyAnchored(await trt.resolve('a.ts', trt.merge('pr-true-rt')), [trtC1Id, trtM1Id])
  })
})

describeWithGit('Timeout fail-open, rename-limit detection, and cache invalidation', () => {
  it('fails open on Pass 1 timeout/AbortError without caching, propagates caller aborts, detects real renameLimit stderr, and invalidates caches', async () => {
    const r = await setupRepo(
      {
        'src.ts': 's1\nsrc-anchor\ns3\ns4\ns5\ns6\ns7\ns8\ns9\ns10\n',
        'f1.ts': 'alpha\n1\n2\n3\n4\n5\n6\n7\n8\n9\n',
        'f2.ts': 'beta\n1\n2\n3\n4\n5\n6\n7\n8\n9\n'
      },
      'c1: init'
    )
    const oldSrcId = await r.anchor('src.ts', r.headSha, 2, 'src-anchor')
    const f1Id = await r.anchor('f1.ts', r.headSha, 1, 'alpha')
    runGit(['mv', 'src.ts', 'dst.ts'], r.repoDir)
    const c2 = r.commit(
      { 'dst.ts': 's1\nsrc-anchor\ns3\ns4\ns5\ns6\ns7\ns8\ns9\ns10\ndst-anchor\n' },
      'c2'
    )
    const dstId = await r.anchor('dst.ts', c2, 11, 'dst-anchor')

    const resolveDst = (gitOptions: InlineChatGitCommandOptions) =>
      r.resolve('dst.ts', c2, { gitOptions })
    const onGit = (
      match: (args: string[]) => boolean,
      onMatch: () => Promise<never> | void,
      useCache = true
    ): InlineChatGitCommandOptions => ({
      useCache,
      gitExec: (args, options) =>
        (match(args) && onMatch()) || gitExecFileAsync(args, { ...options, timeout: undefined }),
      gitExecBuffer: (args, options) =>
        gitExecFileAsyncBuffer(args, { ...options, timeout: undefined })
    })
    const onFollow = (fn: () => Promise<never> | void, useCache = true) =>
      onGit((a) => a.includes('--follow'), fn, useCache)
    const timeoutErr = () => Promise.reject(new GitCommandTimeoutError(3000))

    // 1. Timeout fail-open, short-TTL cooldown + invalidation/expiry, and caller-abort propagation.
    let fakeNow = 1_000_000
    const cooldownTracker = createInlineChatGitRenameTracker({
      registerInvalidation: true,
      timeoutCooldownMs: 45_000,
      now: () => fakeNow
    })
    try {
      const clearAll = () => cooldownTracker.invalidateCache(null, { clearImmutable: true })
      const both = [oldSrcId, dstId]
      const onAdd = onGit((a) => a.includes('--diff-filter=A'), timeoutErr)
      const check = async (opts: InlineChatGitCommandOptions, timedOut: boolean, ids: string[]) => {
        const res = await r.resolve('dst.ts', c2, {
          hooks: { discoverRenamedPaths: cooldownTracker.discoverRenamedPaths },
          gitOptions: opts
        })
        expect(res.renameLookupTimedOut).toBe(timedOut)
        expect(anchoredIds(res)).toEqual([...ids].sort())
      }
      // Budget-starved timeout (<1s) must not record cooldown; full/Pass 2 timeouts (>=1s) record 45s cooldown.
      await check({ ...onFollow(timeoutErr), timeout: 50 }, true, [dstId])
      await check({ useCache: true }, false, both)
      clearAll()
      await check(onFollow(timeoutErr), true, [dstId])
      invalidateGitStatusReads([r.repoDir])
      await check({ useCache: true }, true, [dstId])
      clearAll()
      await check({ useCache: true }, false, both)
      clearAll()
      await check({ ...onAdd, timeout: 2_500 }, true, both)
      await check({ useCache: true }, true, both)
      fakeNow += 45_000
      await check({ useCache: true }, false, both)
    } finally {
      cooldownTracker.dispose()
    }

    const internalAbort = Object.assign(new Error('budget exceeded'), { name: 'AbortError' })
    const abortedPass1 = await resolveDst(onFollow(() => Promise.reject(internalAbort), false))
    expect(abortedPass1.renameLookupTimedOut).toBe(true)
    expect(anchoredIds(abortedPass1)).toEqual([dstId])

    const callerAbort = new AbortController()
    callerAbort.abort()
    await expect(resolveDst({ signal: callerAbort.signal, useCache: false })).rejects.toThrow()
    await expect(resolveDst({ canStart: () => false, useCache: false })).rejects.toMatchObject({
      name: 'AbortError'
    })

    let failBatch = true
    const isCat = (a: string[]) =>
      failBatch && a.includes('cat-file') ? !(failBatch = false) : false
    const pass2Timeout = await resolveDst(onGit(isCat, timeoutErr, false))
    expect(pass2Timeout.renameLookupTimedOut).toBe(true)
    expect(anchoredIds(pass2Timeout)).toEqual([oldSrcId, dstId].sort())

    // Shared concurrency limiter caps in-flight tasks at 4; mapWithConcurrency stops launching after error.
    const limiter = createRenameConcurrencyLimiter(4)
    let inFlight = 0
    let maxInFlight = 0
    await Promise.all(
      Array.from({ length: 12 }, () =>
        limiter.run(async () => {
          maxInFlight = Math.max(maxInFlight, (inFlight += 1))
          await Promise.resolve()
          inFlight -= 1
        })
      )
    )
    expect(maxInFlight).toBe(4)
    let startedAfterFail = 0
    await expect(
      mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (idx) => {
        if (idx === 0) {
          throw new Error('boom')
        }
        await Promise.resolve()
        startedAfterFail += 1
      })
    ).rejects.toThrow('boom')
    expect(startedAfterFail).toBeLessThan(5)

    // 2. Real Git rename-limit warning under LC_ALL=C with renameLimit=1 (2 inexact renames).
    runGit(['rm', 'f1.ts', 'f2.ts'], r.repoDir)
    const c3 = r.commit(
      {
        'g1.ts': 'alpha\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n',
        'g2.ts': 'beta\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n'
      },
      'c3'
    )
    const tightTracker = createInlineChatGitRenameTracker({ renameLimit: 1 })
    try {
      const limitRes = await r.resolve('g1.ts', c3, {
        hooks: { discoverRenamedPaths: tightTracker.discoverRenamedPaths }
      })
      expect(limitRes.renameLimitExceeded).toBe(true)
      expect(limitRes.renameLookupTimedOut).toBe(false)
      const normalRes = await r.resolve('g1.ts', c3)
      expect(normalRes.renameLimitExceeded).toBe(false)
      expect(anchoredIds(normalRes)).toEqual([f1Id])
    } finally {
      tightTracker.dispose()
    }

    for (const kind of ['inexact', 'exhaustive']) {
      expect(
        hasGitRenameLimitWarning(
          `warning: ${kind} rename detection was skipped due to too many files.`
        )
      ).toBe(true)
    }
    expect(hasGitRenameLimitWarning('warning: nothing to report')).toBe(false)
  })
})

describe('Stage 2 R5 domain DB worker regressions', () => {
  it('Stage 2 R5 P1-3: fails closed on duplicate nested threadId, executionHostId, and NUL-escaped keys while protecting valid multi-link chains', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-r5-p1-3-'))
    const { bundleRoot, workerBundlePath } = await buildInlineChatDbWorkerBundle('orca-r5-p1-3-w-')
    const idB = '22222222-2222-4222-8222-222222222222'
    const base = makeEncodedCodexInlineOwner('sess-r5-p1-3')
    const baseJson = JSON.stringify(base)
    const targetA = { agent: 'codex', filePath: `/sessions/rollout-${R4_CODEX_ID}.jsonl` }
    const targetB = { agent: 'codex', filePath: `/sessions/rollout-${idB}.jsonl` }
    const ambiguousCases = [
      {
        name: 'dup-thread-ab',
        json: baseJson.replace(
          `"threadId":"${R4_CODEX_ID}"`,
          `"threadId":"${R4_CODEX_ID}","threadId":"${idB}"`
        )
      },
      {
        name: 'dup-thread-ba',
        json: baseJson.replace(
          `"threadId":"${R4_CODEX_ID}"`,
          `"threadId":"${idB}","threadId":"${R4_CODEX_ID}"`
        )
      },
      {
        name: 'dup-host-local-ssh',
        json: baseJson.replace(
          '"executionHostId":"local"',
          '"executionHostId":"local","executionHostId":"ssh:server"'
        )
      },
      {
        name: 'dup-host-ssh-local',
        json: baseJson.replace(
          '"executionHostId":"local"',
          '"executionHostId":"ssh:server","executionHostId":"local"'
        )
      },
      {
        name: 'nul-escaped-thread-key',
        json: baseJson.replace(
          `"threadId":"${R4_CODEX_ID}"`,
          `"threadId\\u0000x":"${R4_CODEX_ID}","threadId":"${idB}"`
        )
      }
    ]
    try {
      resetBundledSharedInlineChatWorker(workerBundlePath)
      for (const entry of ambiguousCases) {
        expect(entry.json).not.toBe(baseJson)
        const dbPath = join(dir, `${entry.name}.db`)
        seedDomainDb(dbPath, [['sess-r5-p1-3', entry.json]])
        expect({
          case: entry.name,
          readable: (await readInlineChatProviderHandleIndex(dbPath)).readable,
          protectedA: await isInlineChatTranscriptProtected(targetA, dbPath),
          shouldDeleteA: await runRealCodexSweepShouldDelete(join(dir, `sw-${entry.name}`), dbPath)
        }).toEqual({ case: entry.name, readable: false, protectedA: true, shouldDeleteA: false })
      }
      const firstLink =
        Array.isArray(base.providerHandleChain) &&
        typeof base.providerHandleChain[0] === 'object' &&
        base.providerHandleChain[0] !== null
          ? base.providerHandleChain[0]
          : null
      expect(firstLink).not.toBeNull()
      const firstHandle =
        firstLink && 'handle' in firstLink && typeof firstLink.handle === 'object'
          ? firstLink.handle
          : null
      const multiLink = {
        ...base,
        providerHandleChain: [
          firstLink,
          {
            ...firstLink,
            linkId: 'link-r4-2',
            origin: 'forked' as const,
            forkedFromKey: agentSessionProviderHandleKey(codexProviderHandle(R4_CODEX_ID)),
            handle: { ...firstHandle, threadId: idB }
          }
        ]
      }
      const multiPath = join(dir, 'valid-multi-link.db')
      seedDomainDb(multiPath, [['sess-r5-p1-3', JSON.stringify(multiLink)]])
      expect({
        readable: (await readInlineChatProviderHandleIndex(multiPath)).readable,
        protectedA: await isInlineChatTranscriptProtected(targetA, multiPath),
        protectedB: await isInlineChatTranscriptProtected(targetB, multiPath),
        shouldDeleteA: await runRealCodexSweepShouldDelete(join(dir, 'sw-multi-a'), multiPath),
        shouldDeleteB: await runRealCodexSweepShouldDelete(join(dir, 'sw-multi-b'), multiPath, idB)
      }).toEqual({
        readable: true,
        protectedA: true,
        protectedB: true,
        shouldDeleteA: false,
        shouldDeleteB: false
      })
    } finally {
      await disposeSharedInlineChatDbWorkerClient()
      rmSync(bundleRoot, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Stage 2 R5 P2-4: closes read-only domain DB handles after repeated failing queries without retiring the long-lived worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-r5-p2-4-'))
    const { bundleRoot, workerBundlePath } = await buildInlineChatDbWorkerBundle('orca-r5-p2-4-w-')
    const dbPath = join(dir, 'bad-schema.db')
    const renamedPath = join(dir, 'renamed-while-worker-alive.db')
    const setup = new SyncDatabase(dbPath)
    try {
      setup.exec(
        'CREATE TABLE agent_session_records(session_id TEXT); CREATE TABLE agent_session_store_meta(unknown TEXT);'
      )
    } finally {
      setup.close()
    }
    const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
    try {
      for (let i = 0; i < 12; i += 1) {
        const meta = await client.readDomainSessionMetadata(dbPath, ['s'], ['s'])
        expect(meta.warning).toMatch(/no such column/i)
      }
      for (let i = 0; i < 12; i += 1) {
        const tomb = await client.readDomainForgottenChatTombstones(dbPath, ['s'])
        expect(tomb.tombstones).toEqual([])
        expect(tomb.warning).toMatch(/no such column/i)
      }
      // Must succeed immediately without retiring or disposing the worker (no leaked SQLite handles / EBUSY).
      renameSync(dbPath, renamedPath)
      expect(existsSync(dbPath)).toBe(false)
      expect(existsSync(renamedPath)).toBe(true)
    } finally {
      client.dispose()
      await client.retired()
      rmSync(bundleRoot, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Stage 1 R14 P1-1a: protects all 6 corrupt session_id shapes on derived tab_id across setSessionTabVisibility and showSessionTabs', async () => {
    for (let i = 0; i < 6; i += 1) {
      await withR14TabStore(undefined, async (x) => {
        const { a, c } = x.chats
        const tab = x.derivedTab(c)
        x.db.exec(`INSERT INTO agent_session_tabs VALUES ('${tab}',${r14CorruptTabExprs(a)[i]},0)`)
        const snap = `SELECT typeof(session_id)||':'||hex(CAST(session_id AS BLOB)) AS v FROM agent_session_tabs WHERE tab_id='${tab}'`
        const before = x.db.prepare(snap).get()?.v
        const store = x.openStore()
        const r1 = await x.refusal(() => store.setSessionTabVisibility(c, true))
        const r2 = await x.refusal(() => store.showSessionTabs([c]))
        const got = [r1, r2, x.db.prepare(snap).get()?.v, x.mayHold(x.db, a)]
        expect(got).toEqual([x.taken, x.taken, before, true])
        await x.unverified(x.openStore())
      })
    }
  })
})
