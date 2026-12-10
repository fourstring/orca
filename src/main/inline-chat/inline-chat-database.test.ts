import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateSqliteSchema, type SqliteMigration } from '../sqlite/sqlite-schema-write-floor'
import SyncDatabase from '../sqlite/sync-database'
import {
  computeInlineChatDedupKey,
  INLINE_CHAT_MIGRATIONS,
  InlineChatDatabase,
  InlineChatDatabaseReadOnlyError,
  type CreateInlineChatAnchorInput,
  type CreateInlineChatThreadInput,
  type TrunkTrackingEvictionPredicates
} from './inline-chat-database'

const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const COMMIT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const COMMIT_C = 'cccccccccccccccccccccccccccccccccccccccc'
const SHA256_LINES = '1111111111111111111111111111111111111111111111111111111111111111'

const REMOTE_ORG = 'git-remote:github.com/org/x'
const REMOTE_ME = 'git-remote:github.com/me/x'
const REMOTE_EXTRA = 'git-remote:github.com/team/x'

function commitAnchorInput(
  overrides: Partial<CreateInlineChatAnchorInput> = {}
): CreateInlineChatAnchorInput {
  return {
    repoCommonDirKey: '/clones/clone-a/.git',
    remoteKeys: [REMOTE_ORG],
    anchorKind: 'commit',
    originCommitSha: COMMIT_A,
    originCommitSubject: 'feat: initial commit',
    originCommitTimestamp: 1_700_000_000,
    anchorFilePath: 'src/index.ts',
    startLine: 10,
    startCol: 1,
    endLine: 12,
    endCol: 20,
    selectedRawText: 'const x = 1\nconst y = 2\nconst z = 3',
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    selectedLinesSha256: SHA256_LINES,
    contextBefore: '// before',
    contextAfter: '// after',
    ...overrides
  }
}

function threadInput(
  sessionId: string,
  overrides: Partial<CreateInlineChatThreadInput> = {}
): CreateInlineChatThreadInput {
  return {
    sessionId,
    forkKind: 'root',
    originWorkspaceId: 'ws-1',
    originWorktreeIdentityKey: 'wt2:worktree-1',
    title: `Thread ${sessionId}`,
    ...overrides
  }
}

function makeSha(index: number): string {
  return index.toString(16).padStart(40, '0')
}

describe('InlineChatDatabase', () => {
  const tempDirs: string[] = []
  const openDbs: InlineChatDatabase[] = []

  function createTempDbPath(fileName = 'inline-chats.db'): string {
    const dir = mkdtempSync(join(tmpdir(), 'orca-inline-chat-db-'))
    tempDirs.push(dir)
    return join(dir, fileName)
  }

  function openDb(dbPath: string, now?: () => number): InlineChatDatabase {
    const db = InlineChatDatabase.open(dbPath, now ? { now } : undefined)
    openDbs.push(db)
    return db
  }

  afterEach(() => {
    for (const db of openDbs.splice(0)) {
      db.close()
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('deduplicates symmetrically across multi-remote clones in both directions and backfills late-added remotes', () => {
    const dbAFirst = openDb(createTempDbPath('a-first.db'))
    const fromA = dbAFirst.createAnchorAndThread(
      commitAnchorInput({
        repoCommonDirKey: '/clones/clone-a/.git',
        remoteKeys: [REMOTE_ORG]
      }),
      threadInput('sess-a-1')
    )
    const fromB = dbAFirst.createAnchorAndThread(
      commitAnchorInput({
        repoCommonDirKey: '/clones/clone-b/.git',
        remoteKeys: [REMOTE_ME, REMOTE_ORG]
      }),
      threadInput('sess-b-1', { originWorkspaceId: 'ws-b', originWorktreeIdentityKey: 'wt2:b' })
    )
    expect(fromA.reusedAnchor).toBe(false)
    expect(fromB.reusedAnchor).toBe(true)
    expect(fromB.anchor.id).toBe(fromA.anchor.id)
    expect(fromB.remoteKeys).toEqual([REMOTE_ME, REMOTE_ORG])
    expect(dbAFirst.countAnchorsForRepo('/clones/clone-a/.git', [REMOTE_ORG])).toBe(1)
    expect(dbAFirst.countAnchorsForRepo('/clones/clone-b/.git', [REMOTE_ME])).toBe(1)
    expect(dbAFirst.listThreadsForAnchor(fromA.anchor.id).map((t) => t.sessionId)).toEqual([
      'sess-a-1',
      'sess-b-1'
    ])

    // Reverse direction: Clone B (origin=me/x + upstream=org/x) creates first, then Clone A (origin=org/x) matches.
    const dbBFirst = openDb(createTempDbPath('b-first.db'))
    const createdByB = dbBFirst.createAnchorAndThread(
      commitAnchorInput({
        repoCommonDirKey: '/clones/clone-b/.git',
        remoteKeys: [REMOTE_ME, REMOTE_ORG]
      }),
      threadInput('sess-rev-b')
    )
    const reusedByA = dbBFirst.createAnchorAndThread(
      commitAnchorInput({
        repoCommonDirKey: '/clones/clone-a/.git',
        remoteKeys: [REMOTE_ORG]
      }),
      threadInput('sess-rev-a')
    )
    expect(createdByB.reusedAnchor).toBe(false)
    expect(reusedByA.reusedAnchor).toBe(true)
    expect(reusedByA.anchor.id).toBe(createdByB.anchor.id)
    expect(reusedByA.remoteKeys).toEqual([REMOTE_ME, REMOTE_ORG])

    // Late remote backfill: repo starts with 0 remotes, later adds REMOTE_ORG, and a second clone then discovers it.
    const dbLateRemote = openDb(createTempDbPath('late-remote.db'))
    const localCreated = dbLateRemote.createAnchorAndThread(
      commitAnchorInput({
        repoCommonDirKey: '/clones/local-only/.git',
        remoteKeys: []
      }),
      threadInput('sess-local-1')
    )
    expect(localCreated.remoteKeys).toEqual([])
    expect(dbLateRemote.countAnchorsForRepo('/clones/second-clone/.git', [REMOTE_ORG])).toBe(0)

    const listedAfterAddingRemote = dbLateRemote.listAnchorsForRepo('/clones/local-only/.git', [
      REMOTE_ORG
    ])
    expect(listedAfterAddingRemote).toHaveLength(1)
    expect(listedAfterAddingRemote[0]!.remoteKeys).toEqual([REMOTE_ORG])
    expect(dbLateRemote.getAnchorRemotes(localCreated.anchor.id)).toEqual([REMOTE_ORG])

    expect(dbLateRemote.countAnchorsForRepo('/clones/second-clone/.git', [REMOTE_ORG])).toBe(1)
    const discoveredBySecondClone = dbLateRemote.listAnchorsForRepo('/clones/second-clone/.git', [
      REMOTE_ORG
    ])
    expect(discoveredBySecondClone).toHaveLength(1)
    expect(discoveredBySecondClone[0]!.anchor.id).toBe(localCreated.anchor.id)
  })

  it('atomically merges threads (preserving parent_thread_id), history, and remotes on reanchor and promotion collisions while cascading stale tracking', () => {
    const dbPath = createTempDbPath('merge.db')
    const db = openDb(dbPath, () => 1_700_000_000_000)

    // Anchor B is the pre-existing target anchor at COMMIT_B lines 20..22.
    const targetB = db.createAnchorAndThread(
      commitAnchorInput({
        id: 'anchor-b',
        repoCommonDirKey: '/clones/clone-a/.git',
        remoteKeys: [REMOTE_ORG],
        originCommitSha: COMMIT_B,
        anchorFilePath: 'src/target.ts',
        startLine: 20,
        startCol: 1,
        endLine: 22,
        endCol: 10,
        reanchoredHistoryJson: JSON.stringify([
          {
            previousAnchorKind: 'commit',
            previousOriginCommitSha: COMMIT_C,
            previousBaseCommitSha: null,
            previousAnchorFilePath: 'src/oldest.ts',
            previousRange: { startLine: 1, startCol: 1, endLine: 2, endCol: 5 },
            reanchoredAt: 1_699_000_000_000
          }
        ])
      }),
      threadInput('sess-b-root', { id: 'thread-b-root', createdAt: 100 })
    )
    db.upsertTrunkTracking(
      {
        anchorId: targetB.anchor.id,
        repoCommonDirKey: '/clones/clone-a/.git',
        branchRef: 'refs/heads/main',
        trackingCommitSha: COMMIT_B,
        trackingFilePath: 'src/target.ts',
        trackingStartLine: 20,
        trackingEndLine: 22,
        updatedAt: 500
      },
      {
        headAncestorShas: new Set(),
        branchReachableShas: new Set(),
        evaluatedBranchRefs: new Set()
      }
    )

    // Anchor A starts elsewhere with a 3-level thread tree, existing history, distinct remote, and stale tracking.
    const sourceA = db.createAnchorAndThread(
      commitAnchorInput({
        id: 'anchor-a',
        repoCommonDirKey: '/clones/clone-a/.git',
        remoteKeys: [REMOTE_ME],
        originCommitSha: COMMIT_A,
        anchorFilePath: 'src/source.ts',
        startLine: 5,
        startCol: 2,
        endLine: 7,
        endCol: 15,
        reanchoredHistoryJson: JSON.stringify([
          {
            previousAnchorKind: 'folder',
            previousOriginCommitSha: null,
            previousBaseCommitSha: null,
            previousAnchorFilePath: 'src/legacy.ts',
            previousRange: { startLine: 3, startCol: 1, endLine: 4, endCol: 8 },
            reanchoredAt: 1_699_500_000_000
          }
        ])
      }),
      threadInput('sess-a-root', { id: 'thread-a-root', createdAt: 200 })
    )
    db.createThreadOnAnchor(
      sourceA.anchor.id,
      threadInput('sess-a-child', {
        id: 'thread-a-child',
        parentThreadId: 'thread-a-root',
        forkSourceItemId: 'item-1',
        forkKind: 'native-fork',
        createdAt: 210
      })
    )
    db.createThreadOnAnchor(
      sourceA.anchor.id,
      threadInput('sess-a-grandchild', {
        id: 'thread-a-grandchild',
        parentThreadId: 'thread-a-child',
        forkSourceItemId: 'item-2',
        forkKind: 'cross-worktree-branch',
        createdAt: 220
      })
    )
    db.upsertTrunkTracking(
      {
        anchorId: sourceA.anchor.id,
        repoCommonDirKey: '/clones/clone-a/.git',
        branchRef: 'refs/heads/main',
        trackingCommitSha: COMMIT_A,
        trackingFilePath: 'src/source.ts',
        trackingStartLine: 5,
        trackingEndLine: 7,
        updatedAt: 400
      },
      {
        headAncestorShas: new Set(),
        branchReachableShas: new Set(),
        evaluatedBranchRefs: new Set()
      }
    )

    // Re-anchoring A onto B's coordinates merges A into B atomically.
    const reanchorResult = db.reanchorAnchor({
      anchorId: sourceA.anchor.id,
      remoteKeys: [REMOTE_EXTRA],
      anchorKind: 'commit',
      originCommitSha: COMMIT_B,
      originCommitSubject: 'target commit',
      originCommitTimestamp: 1_700_000_100,
      anchorFilePath: 'src/target.ts',
      startLine: 20,
      startCol: 1,
      endLine: 22,
      endCol: 10,
      selectedRawText: 'updated text',
      selectedVisibleText: null,
      visibleTextOccurrence: null,
      selectedLinesSha256: SHA256_LINES,
      updatedAt: 1_700_000_200_000
    })

    expect(reanchorResult).not.toBeNull()
    expect(reanchorResult!.anchor.id).toBe(targetB.anchor.id)
    expect(reanchorResult!.mergedFromAnchorId).toBe(sourceA.anchor.id)
    expect(reanchorResult!.remoteKeys).toEqual([REMOTE_ME, REMOTE_ORG, REMOTE_EXTRA])
    expect(db.getAnchorById(sourceA.anchor.id)).toBeNull()

    // All 4 threads now live under B with multi-level parent_thread_id links intact.
    const mergedThreads = db.listThreadsForAnchor(targetB.anchor.id)
    expect(mergedThreads.map((t) => ({ id: t.id, parent: t.parentThreadId }))).toEqual([
      { id: 'thread-b-root', parent: null },
      { id: 'thread-a-root', parent: null },
      { id: 'thread-a-child', parent: 'thread-a-root' },
      { id: 'thread-a-grandchild', parent: 'thread-a-child' }
    ])

    // History concatenated: B's history + A's history + A's pre-reanchor snapshot.
    expect(reanchorResult!.anchor.reanchoredHistory).toEqual([
      {
        previousAnchorKind: 'commit',
        previousOriginCommitSha: COMMIT_C,
        previousBaseCommitSha: null,
        previousAnchorFilePath: 'src/oldest.ts',
        previousRange: { startLine: 1, startCol: 1, endLine: 2, endCol: 5 },
        reanchoredAt: 1_699_000_000_000
      },
      {
        previousAnchorKind: 'folder',
        previousOriginCommitSha: null,
        previousBaseCommitSha: null,
        previousAnchorFilePath: 'src/legacy.ts',
        previousRange: { startLine: 3, startCol: 1, endLine: 4, endCol: 8 },
        reanchoredAt: 1_699_500_000_000
      },
      {
        previousAnchorKind: 'commit',
        previousOriginCommitSha: COMMIT_A,
        previousBaseCommitSha: null,
        previousAnchorFilePath: 'src/source.ts',
        previousRange: { startLine: 5, startCol: 2, endLine: 7, endCol: 15 },
        reanchoredAt: 1_700_000_200_000
      }
    ])

    // Stale tracking rows for deleted A were cascaded; B's tracking row survived untouched.
    expect(db.listTrunkTrackingForAnchor(sourceA.anchor.id, '/clones/clone-a/.git')).toEqual([])
    expect(db.listTrunkTrackingForAnchor(targetB.anchor.id, '/clones/clone-a/.git')).toHaveLength(1)

    // Promotion collision: uncommitted anchor U promoted onto B's coordinates also merges cleanly.
    const uncommitted = db.createAnchorAndThread(
      {
        id: 'anchor-uncommitted',
        repoCommonDirKey: '/clones/clone-a/.git',
        remoteKeys: [],
        anchorKind: 'uncommitted',
        uncommittedSource: 'working-tree',
        baseCommitSha: COMMIT_A,
        ownerWorktreeKey: 'wt2:worktree-1',
        anchorFilePath: 'src/target.ts',
        startLine: 20,
        startCol: 1,
        endLine: 22,
        endCol: 10,
        selectedRawText: 'draft',
        selectedLinesSha256: SHA256_LINES
      },
      threadInput('sess-u-root', { id: 'thread-u-root', createdAt: 300 })
    )
    db.createThreadOnAnchor(
      uncommitted.anchor.id,
      threadInput('sess-u-child', {
        id: 'thread-u-child',
        parentThreadId: 'thread-u-root',
        forkKind: 'native-fork',
        createdAt: 310
      })
    )
    expect(db.listActiveUncommittedAnchorsForWorktree('wt2:worktree-1')).toHaveLength(1)

    const promoted = db.promoteUncommittedAnchor({
      anchorId: uncommitted.anchor.id,
      originCommitSha: COMMIT_B,
      originCommitSubject: 'target commit',
      originCommitTimestamp: 1_700_000_300,
      anchorFilePath: 'src/target.ts',
      startLine: 20,
      startCol: 1,
      endLine: 22,
      endCol: 10,
      remoteKeys: [REMOTE_ORG],
      updatedAt: 1_700_000_300_000
    })

    expect(promoted).not.toBeNull()
    expect(promoted!.anchor.id).toBe(targetB.anchor.id)
    expect(promoted!.mergedFromAnchorId).toBe(uncommitted.anchor.id)
    expect(db.getAnchorById(uncommitted.anchor.id)).toBeNull()
    expect(db.listActiveUncommittedAnchorsForWorktree('wt2:worktree-1')).toEqual([])
    const finalThreads = db.listThreadsForAnchor(targetB.anchor.id)
    expect(finalThreads.find((t) => t.id === 'thread-u-child')?.parentThreadId).toBe(
      'thread-u-root'
    )

    // Verify raw DB has zero orphaned tracking/remote rows for deleted shells.
    const raw = new SyncDatabase(dbPath, { readonly: true })
    try {
      expect(
        raw
          .prepare('SELECT COUNT(*) AS count FROM inline_chat_anchor_tracking WHERE anchor_id = ?')
          .get(sourceA.anchor.id)?.count
      ).toBe(0)
      expect(
        raw
          .prepare('SELECT COUNT(*) AS count FROM inline_chat_anchor_remotes WHERE anchor_id = ?')
          .get(sourceA.anchor.id)?.count
      ).toBe(0)
    } finally {
      raw.close()
    }
  })

  it('never modifies inline_chat_anchors dedup_key or origin_* during trunk keep-alive upsert or touch', () => {
    const db = openDb(createTempDbPath('keepalive-immutable.db'), () => 1_700_000_000_000)
    const created = db.createAnchorAndThread(
      commitAnchorInput({
        repoCommonDirKey: '/clones/main/.git',
        remoteKeys: [REMOTE_ORG],
        originCommitSha: COMMIT_A,
        originCommitSubject: 'original feature commit',
        originCommitTimestamp: 1_699_999_000,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000
      }),
      threadInput('sess-keepalive')
    )
    const beforeSnapshot = db.getAnchorById(created.anchor.id)
    expect(beforeSnapshot).not.toBeNull()

    const expectedDedupKey = computeInlineChatDedupKey({
      repoCommonDirKey: '/clones/main/.git',
      anchorKind: 'commit',
      originCommitSha: COMMIT_A,
      baseCommitSha: null,
      ownerWorktreeKey: null,
      anchorFilePath: 'src/index.ts',
      startLine: 10,
      startCol: 1,
      endLine: 12,
      endCol: 20,
      selectedVisibleText: null,
      visibleTextOccurrence: null
    })
    expect(beforeSnapshot!.dedupKey).toBe(expectedDedupKey)

    const upsertRes = db.upsertTrunkTracking(
      {
        anchorId: created.anchor.id,
        repoCommonDirKey: '/clones/main/.git',
        branchRef: 'refs/heads/main',
        trackingCommitSha: COMMIT_B,
        trackingFilePath: 'src/renamed.ts',
        trackingStartLine: 42,
        trackingEndLine: 44,
        updatedAt: 1_700_000_500_000
      },
      {
        headAncestorShas: new Set(),
        branchReachableShas: new Set(),
        evaluatedBranchRefs: new Set()
      }
    )
    expect(upsertRes.upserted).toBe(true)
    expect(
      db.touchTrunkTracking(
        created.anchor.id,
        '/clones/main/.git',
        'refs/heads/main',
        1_700_000_900_000
      )
    ).toBe(true)

    const afterSnapshot = db.getAnchorById(created.anchor.id)
    expect(afterSnapshot).toEqual(beforeSnapshot)
    expect(db.listTrunkTrackingForAnchor(created.anchor.id, '/clones/main/.git')).toEqual([
      {
        anchorId: created.anchor.id,
        repoCommonDirKey: '/clones/main/.git',
        branchRef: 'refs/heads/main',
        trackingCommitSha: COMMIT_B,
        trackingFilePath: 'src/renamed.ts',
        trackingStartLine: 42,
        trackingEndLine: 44,
        updatedAt: 1_700_000_900_000
      }
    ])
  })

  it('enforces 9th-row eviction invariants: protects HEAD ancestors, prefers unreachable then oldest, and enforces TOCTOU fail-safe', () => {
    const db = openDb(createTempDbPath('eviction.db'))
    const repoKey = '/clones/main/.git'
    const { anchor } = db.createAnchorAndThread(
      commitAnchorInput({ repoCommonDirKey: repoKey }),
      threadInput('sess-evict')
    )

    const emptyPredicates: TrunkTrackingEvictionPredicates = {
      headAncestorShas: new Set(),
      branchReachableShas: new Set(),
      evaluatedBranchRefs: new Set()
    }

    // Seed 8 tracking rows:
    // b1 (t=100, HEAD ancestor) - oldest, must NEVER be evicted
    // b2 (t=200, reachable)     - older than b3/b4, but reachable
    // b3 (t=300, unreachable)   - oldest unreachable -> evicted first
    // b4 (t=400, unreachable)   - second unreachable
    // b5..b7 (t=500..700, reachable)
    // b8 (t=50, concurrent/unevaluated, unreachable!) - absent from evaluatedBranchRefs -> TOCTOU fail-safe!
    const seedRows = [
      { branchRef: 'refs/heads/b1-head', sha: makeSha(1), updatedAt: 100 },
      { branchRef: 'refs/heads/b2-reach-old', sha: makeSha(2), updatedAt: 200 },
      { branchRef: 'refs/heads/b3-unreach-old', sha: makeSha(3), updatedAt: 300 },
      { branchRef: 'refs/heads/b4-unreach-new', sha: makeSha(4), updatedAt: 400 },
      { branchRef: 'refs/heads/b5-reach', sha: makeSha(5), updatedAt: 500 },
      { branchRef: 'refs/heads/b6-reach', sha: makeSha(6), updatedAt: 600 },
      { branchRef: 'refs/heads/b7-reach', sha: makeSha(7), updatedAt: 700 },
      { branchRef: 'refs/heads/b8-concurrent', sha: makeSha(8), updatedAt: 50 }
    ]
    for (const row of seedRows) {
      db.upsertTrunkTracking(
        {
          anchorId: anchor.id,
          repoCommonDirKey: repoKey,
          branchRef: row.branchRef,
          trackingCommitSha: row.sha,
          trackingFilePath: 'src/index.ts',
          trackingStartLine: 10,
          trackingEndLine: 12,
          updatedAt: row.updatedAt
        },
        emptyPredicates
      )
    }
    expect(db.listTrunkTrackingForAnchor(anchor.id, repoKey)).toHaveLength(8)

    // 9th row insert: b8-concurrent is NOT in evaluatedBranchRefs (simulating concurrent write after precomputation).
    // Even though b8-concurrent is oldest (t=50) and unreachable, TOCTOU fail-safe must protect it,
    // b1-head must be protected as HEAD ancestor, and b3-unreach-old must be evicted (unreachable before b2-reach-old).
    const ninth = db.upsertTrunkTracking(
      {
        anchorId: anchor.id,
        repoCommonDirKey: repoKey,
        branchRef: 'refs/remotes/origin/main',
        trackingCommitSha: makeSha(9),
        trackingFilePath: 'src/index.ts',
        trackingStartLine: 10,
        trackingEndLine: 12,
        updatedAt: 900
      },
      {
        headAncestorShas: new Set([makeSha(1)]),
        branchReachableShas: new Set([makeSha(2), makeSha(5), makeSha(6), makeSha(7)]),
        evaluatedBranchRefs: new Set([
          'refs/heads/b1-head',
          'refs/heads/b2-reach-old',
          'refs/heads/b3-unreach-old',
          'refs/heads/b4-unreach-new',
          'refs/heads/b5-reach',
          'refs/heads/b6-reach',
          'refs/heads/b7-reach'
        ])
      }
    )
    expect(ninth.evictedBranchRefs).toEqual(['refs/heads/b3-unreach-old'])
    const remainingAfterNinth = db
      .listTrunkTrackingForAnchor(anchor.id, repoKey)
      .map((r) => r.branchRef)
    expect(remainingAfterNinth).toContain('refs/heads/b1-head')
    expect(remainingAfterNinth).toContain('refs/heads/b8-concurrent')
    expect(remainingAfterNinth).toContain('refs/heads/b2-reach-old')
    expect(remainingAfterNinth).not.toContain('refs/heads/b3-unreach-old')

    // 10th row when ALL evaluated existing rows are HEAD ancestors and remaining row is unevaluated:
    // must safely evict 0 rows rather than violating HEAD-ancestor or TOCTOU fail-safe invariants.
    const protectedAll = db.upsertTrunkTracking(
      {
        anchorId: anchor.id,
        repoCommonDirKey: repoKey,
        branchRef: 'refs/heads/b10-extra',
        trackingCommitSha: makeSha(10),
        trackingFilePath: 'src/index.ts',
        trackingStartLine: 10,
        trackingEndLine: 12,
        updatedAt: 1000
      },
      {
        headAncestorShas: new Set([
          makeSha(1),
          makeSha(2),
          makeSha(4),
          makeSha(5),
          makeSha(6),
          makeSha(7),
          makeSha(9)
        ]),
        branchReachableShas: new Set(),
        evaluatedBranchRefs: new Set([
          'refs/heads/b1-head',
          'refs/heads/b2-reach-old',
          'refs/heads/b4-unreach-new',
          'refs/heads/b5-reach',
          'refs/heads/b6-reach',
          'refs/heads/b7-reach',
          'refs/remotes/origin/main'
        ])
      }
    )
    expect(protectedAll.evictedBranchRefs).toEqual([])
    expect(db.listTrunkTrackingForAnchor(anchor.id, repoKey)).toHaveLength(9)
  })

  it('keeps the anchor when deleting one of multiple threads and cascades remotes and tracking when deleting the last thread', () => {
    const dbPath = createTempDbPath('cascade.db')
    const db = openDb(dbPath)
    const { anchor, thread: t1 } = db.createAnchorAndThread(
      commitAnchorInput({ remoteKeys: [REMOTE_ORG, REMOTE_ME] }),
      threadInput('sess-1', { id: 'thread-1' })
    )
    const { thread: t2 } = db.createThreadOnAnchor(
      anchor.id,
      threadInput('sess-2', { id: 'thread-2', parentThreadId: t1.id, forkKind: 'native-fork' })
    )
    db.upsertTrunkTracking(
      {
        anchorId: anchor.id,
        repoCommonDirKey: '/clones/clone-a/.git',
        branchRef: 'refs/heads/main',
        trackingCommitSha: COMMIT_A,
        trackingFilePath: 'src/index.ts',
        trackingStartLine: 10,
        trackingEndLine: 12,
        updatedAt: 100
      },
      {
        headAncestorShas: new Set(),
        branchReachableShas: new Set(),
        evaluatedBranchRefs: new Set()
      }
    )

    // Deleting t1 keeps anchor, sets t2.parentThreadId to null (ON DELETE SET NULL), and preserves remotes/tracking.
    const firstDelete = db.deleteThread(t1.id)
    expect(firstDelete.deleted).toBe(true)
    expect(firstDelete.anchorDeleted).toBe(false)
    expect(firstDelete.anchorId).toBe(anchor.id)
    expect(db.getAnchorById(anchor.id)).not.toBeNull()
    expect(db.getThreadById(t2.id)?.parentThreadId).toBeNull()
    expect(db.getAnchorRemotes(anchor.id)).toEqual([REMOTE_ME, REMOTE_ORG])
    expect(db.listTrunkTrackingForAnchor(anchor.id, '/clones/clone-a/.git')).toHaveLength(1)

    // Deleting the final thread (via deleteThreadBySessionId) deletes the anchor and cascades remotes + tracking.
    const finalDelete = db.deleteThreadBySessionId('sess-2')
    expect(finalDelete.deleted).toBe(true)
    expect(finalDelete.anchorDeleted).toBe(true)
    expect(finalDelete.anchorId).toBe(anchor.id)
    expect(db.getAnchorById(anchor.id)).toBeNull()
    expect(db.listAllThreadSessionIds()).toEqual([])

    const raw = new SyncDatabase(dbPath, { readonly: true })
    try {
      expect(
        raw
          .prepare('SELECT COUNT(*) AS count FROM inline_chat_anchor_remotes WHERE anchor_id = ?')
          .get(anchor.id)?.count
      ).toBe(0)
      expect(
        raw
          .prepare('SELECT COUNT(*) AS count FROM inline_chat_anchor_tracking WHERE anchor_id = ?')
          .get(anchor.id)?.count
      ).toBe(0)
    } finally {
      raw.close()
    }
  })

  it('writes immutable db_created_at once into standard schema_meta, sets WAL + foreign_keys, and enforces write-floor read-only mode', () => {
    const dbPath = createTempDbPath('watermark-and-floor.db')
    const initialWatermark = 1_700_000_111_222

    const firstOpen = InlineChatDatabase.open(dbPath, { now: () => initialWatermark })
    expect(firstOpen.isOpen()).toBe(true)
    expect(firstOpen.checkIntegrity()).toBe(true)
    expect(firstOpen.getDbCreatedAt()).toBe(initialWatermark)
    const { anchor } = firstOpen.createAnchorAndThread(
      commitAnchorInput(),
      threadInput('sess-watermark')
    )
    // Enforcing PRAGMA foreign_keys = ON rejects nonexistent parent_thread_id on the live connection.
    expect(() =>
      firstOpen.createThreadOnAnchor(
        anchor.id,
        threadInput('sess-bad-parent', { parentThreadId: 'nonexistent-parent' })
      )
    ).toThrow(/FOREIGN KEY/i)
    firstOpen.close()
    expect(firstOpen.isOpen()).toBe(false)

    // Reopen at a much later timestamp: db_created_at MUST remain identical.
    const secondOpen = InlineChatDatabase.open(dbPath, { now: () => 1_900_000_999_999 })
    expect(secondOpen.getDbCreatedAt()).toBe(initialWatermark)
    expect(secondOpen.schemaAccess).toBe('current')
    expect(secondOpen.readOnly).toBe(false)
    secondOpen.close()

    // Inspect raw SQLite pragmas and standard schema_meta (no custom inline_chat_schema_meta table).
    const raw = new SyncDatabase(dbPath)
    try {
      expect(raw.pragma('journal_mode', { simple: true })).toBe('wal')
      expect(raw.pragma('user_version', { simple: true })).toBe(1)
      expect(
        raw.prepare("SELECT value FROM schema_meta WHERE key = 'write_floor'").get()?.value
      ).toBe(1)
      expect(
        raw.prepare("SELECT value FROM schema_meta WHERE key = 'db_created_at'").get()?.value
      ).toBe(initialWatermark)
      expect(
        raw
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inline_chat_schema_meta'"
          )
          .get()
      ).toBeUndefined()

      // Simulate a newer build raising the write floor.
      const futureBreaking: SqliteMigration = {
        raisesWriteFloor: true,
        sql: 'ALTER TABLE inline_chat_threads ADD COLUMN future_required TEXT NOT NULL DEFAULT ""'
      }
      expect(migrateSqliteSchema(raw, [...INLINE_CHAT_MIGRATIONS, futureBreaking])).toBe('current')
    } finally {
      raw.close()
    }

    const readOnlyDb = openDb(dbPath, () => 2_000_000_000_000)
    expect(readOnlyDb.schemaAccess).toBe('read-only')
    expect(readOnlyDb.readOnly).toBe(true)
    expect(readOnlyDb.getDbCreatedAt()).toBe(initialWatermark)
    expect(readOnlyDb.listAllThreadSessionIds()).toEqual(['sess-watermark'])
    expect(() =>
      readOnlyDb.createAnchorAndThread(commitAnchorInput(), threadInput('sess-blocked'))
    ).toThrow(InlineChatDatabaseReadOnlyError)
  })

  it('prevents dedup_key delimiter collisions, isolates folder anchors from remotes, and updates uncommitted base/orphan/thread metadata', () => {
    const key1 = computeInlineChatDedupKey({
      repoCommonDirKey: 'repo|a',
      anchorKind: 'commit',
      originCommitSha: COMMIT_A,
      baseCommitSha: null,
      ownerWorktreeKey: null,
      anchorFilePath: 'b',
      startLine: 1,
      startCol: 1,
      endLine: 1,
      endCol: 2,
      selectedVisibleText: null,
      visibleTextOccurrence: null
    })
    const key2 = computeInlineChatDedupKey({
      repoCommonDirKey: 'repo',
      anchorKind: 'commit',
      originCommitSha: COMMIT_A,
      baseCommitSha: null,
      ownerWorktreeKey: null,
      anchorFilePath: 'a|b',
      startLine: 1,
      startCol: 1,
      endLine: 1,
      endCol: 2,
      selectedVisibleText: null,
      visibleTextOccurrence: null
    })
    expect(key1).not.toBe(key2)

    const db = openDb(createTempDbPath('misc-invariants.db'), () => 1_700_000_000_000)

    // Folder anchors must never persist rows in inline_chat_anchor_remotes even if remotes are passed.
    const folder = db.createAnchorAndThread(
      {
        repoCommonDirKey: 'folder:/tmp/plain-dir',
        remoteKeys: [REMOTE_ORG],
        anchorKind: 'folder',
        anchorFilePath: 'notes.md',
        startLine: 1,
        startCol: 1,
        endLine: 2,
        endCol: 5,
        selectedRawText: '# Hi',
        selectedVisibleText: 'Hi',
        visibleTextOccurrence: 0,
        selectedLinesSha256: SHA256_LINES
      },
      threadInput('sess-folder-1')
    )
    expect(folder.remoteKeys).toEqual([])
    expect(db.backfillAnchorRemotes([folder.anchor.id], [REMOTE_ORG])).toBe(0)
    expect(db.getAnchorRemotes(folder.anchor.id)).toEqual([])

    // Thread rename and delivered instructions persistence.
    const renamed = db.renameThread(folder.thread.id, 'Renamed question', 1_700_000_010_000)
    expect(renamed?.title).toBe('Renamed question')
    expect(
      db.updateThreadDeliveredInstructions(
        folder.thread.id,
        'a'.repeat(64),
        JSON.stringify({ provider: 'claude', rewind: 0, handleRootId: null }),
        1_700_000_020_000
      )
    ).toBe(true)
    const updatedThread = db.getThreadBySessionId('sess-folder-1')
    expect(updatedThread?.deliveredInstructionsKey).toBe('a'.repeat(64))
    expect(updatedThread?.deliveredInstructionsContext).toContain('"provider":"claude"')

    // Advance uncommitted base recomputes dedup_key; marking orphaned excludes it from active list.
    const draft = db.createAnchorAndThread(
      {
        repoCommonDirKey: '/clones/main/.git',
        remoteKeys: [REMOTE_ORG],
        anchorKind: 'uncommitted',
        uncommittedSource: 'index',
        baseCommitSha: COMMIT_A,
        ownerWorktreeKey: 'wt2:main',
        anchorFilePath: 'src/draft.ts',
        startLine: 3,
        startCol: 1,
        endLine: 4,
        endCol: 8,
        selectedRawText: 'draft',
        selectedLinesSha256: SHA256_LINES
      },
      threadInput('sess-draft')
    )
    const advanced = db.advanceUncommittedAnchorBase({
      anchorId: draft.anchor.id,
      newBaseCommitSha: COMMIT_B,
      updatedAt: 1_700_000_030_000
    })
    expect(advanced).not.toBeNull()
    expect(advanced!.anchor.baseCommitSha).toBe(COMMIT_B)
    expect(advanced!.anchor.dedupKey).not.toBe(draft.anchor.dedupKey)

    expect(db.markUncommittedAnchorOrphaned(draft.anchor.id, 1_700_000_040_000)).toBe(true)
    expect(db.getAnchorById(draft.anchor.id)?.uncommittedState).toBe('orphaned')
    expect(db.listActiveUncommittedAnchorsForWorktree('wt2:main')).toEqual([])
    expect(db.markUncommittedAnchorOrphaned(draft.anchor.id, 1_700_000_050_000)).toBe(false)
  })
})
