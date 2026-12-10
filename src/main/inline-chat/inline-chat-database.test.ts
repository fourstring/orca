import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateSqliteSchema, type SqliteMigration } from '../sqlite/sqlite-schema-write-floor'
import SyncDatabase from '../sqlite/sync-database'
import {
  computeInlineChatDedupKey,
  computeOrphanedAnchorDedupKey,
  INLINE_CHAT_MIGRATIONS,
  InlineChatDatabase,
  InlineChatDatabaseReadOnlyError,
  type CreateInlineChatAnchorInput,
  type CreateInlineChatThreadInput,
  type TrunkTrackingEvictionPredicates,
  type UpsertTrunkTrackingInput
} from './inline-chat-database'

const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const COMMIT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const COMMIT_C = 'cccccccccccccccccccccccccccccccccccccccc'
const SHA256_LINES = '1111111111111111111111111111111111111111111111111111111111111111'
const SHA256_LINES_ALT = '2222222222222222222222222222222222222222222222222222222222222222'

const REMOTE_ORG = 'git-remote:github.com/org/x'
const REMOTE_ME = 'git-remote:github.com/me/x'
const REMOTE_EXTRA = 'git-remote:github.com/team/x'

const EMPTY_PREDICATES: TrunkTrackingEvictionPredicates = {
  headAncestorShas: new Set(),
  branchReachableShas: new Set(),
  evaluatedTrackingShas: new Map()
}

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

function uncommittedAnchorInput(
  overrides: Partial<CreateInlineChatAnchorInput> = {}
): CreateInlineChatAnchorInput {
  return {
    repoCommonDirKey: '/clones/clone-a/.git',
    remoteKeys: [REMOTE_ORG],
    anchorKind: 'uncommitted',
    uncommittedSource: 'working-tree',
    baseCommitSha: COMMIT_A,
    ownerWorktreeKey: 'wt2:worktree-1',
    anchorFilePath: 'src/draft.ts',
    startLine: 5,
    startCol: 1,
    endLine: 7,
    endCol: 10,
    selectedRawText: 'draft',
    selectedLinesSha256: SHA256_LINES,
    ...overrides
  }
}

function folderAnchorInput(
  overrides: Partial<CreateInlineChatAnchorInput> = {}
): CreateInlineChatAnchorInput {
  return {
    repoCommonDirKey: 'folder:/tmp/plain-dir',
    remoteKeys: [],
    anchorKind: 'folder',
    anchorFilePath: 'notes.md',
    startLine: 1,
    startCol: 1,
    endLine: 2,
    endCol: 5,
    selectedRawText: '# V1',
    selectedVisibleText: 'V1',
    visibleTextOccurrence: 0,
    selectedLinesSha256: SHA256_LINES,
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

function trackingInput(
  anchorId: string,
  repoCommonDirKey: string,
  branchRef: string,
  trackingCommitSha: string,
  updatedAt: number,
  overrides: Partial<UpsertTrunkTrackingInput> = {}
): UpsertTrunkTrackingInput {
  return {
    anchorId,
    repoCommonDirKey,
    branchRef,
    trackingCommitSha,
    trackingFilePath: 'src/index.ts',
    trackingStartLine: 10,
    trackingEndLine: 12,
    updatedAt,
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
      commitAnchorInput({ repoCommonDirKey: '/clones/clone-a/.git', remoteKeys: [REMOTE_ORG] }),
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

    // Reverse direction: Clone B creates first, then Clone A matches.
    const dbBFirst = openDb(createTempDbPath('b-first.db'))
    const createdByB = dbBFirst.createAnchorAndThread(
      commitAnchorInput({
        repoCommonDirKey: '/clones/clone-b/.git',
        remoteKeys: [REMOTE_ME, REMOTE_ORG]
      }),
      threadInput('sess-rev-b')
    )
    const reusedByA = dbBFirst.createAnchorAndThread(
      commitAnchorInput({ repoCommonDirKey: '/clones/clone-a/.git', remoteKeys: [REMOTE_ORG] }),
      threadInput('sess-rev-a')
    )
    expect(createdByB.reusedAnchor).toBe(false)
    expect(reusedByA.reusedAnchor).toBe(true)
    expect(reusedByA.anchor.id).toBe(createdByB.anchor.id)
    expect(reusedByA.remoteKeys).toEqual([REMOTE_ME, REMOTE_ORG])

    // Late remote backfill: repo starts with 0 remotes, adds REMOTE_ORG, second clone discovers it.
    const dbLateRemote = openDb(createTempDbPath('late-remote.db'))
    const localCreated = dbLateRemote.createAnchorAndThread(
      commitAnchorInput({ repoCommonDirKey: '/clones/local-only/.git', remoteKeys: [] }),
      threadInput('sess-local-1')
    )
    expect(localCreated.remoteKeys).toEqual([])
    expect(dbLateRemote.countAnchorsForRepo('/clones/second-clone/.git', [REMOTE_ORG])).toBe(0)

    const listed = dbLateRemote.listAnchorsForRepo('/clones/local-only/.git', [REMOTE_ORG])
    expect(listed).toHaveLength(1)
    expect(listed[0]!.remoteKeys).toEqual([REMOTE_ORG])
    expect(dbLateRemote.getAnchorRemotes(localCreated.anchor.id)).toEqual([REMOTE_ORG])
    expect(dbLateRemote.countAnchorsForRepo('/clones/second-clone/.git', [REMOTE_ORG])).toBe(1)
    expect(
      dbLateRemote.listAnchorsForRepo('/clones/second-clone/.git', [REMOTE_ORG])[0]!.anchor.id
    ).toBe(localCreated.anchor.id)

    // Passive read by a foreign clone Q ({q, tmpl}) matching P's anchor ({p, tmpl}) MUST NOT backfill q onto P's anchor,
    // so unrelated clone R ({q}) never gains visibility into P's anchor.
    const remoteTmpl = 'git-remote:github.com/org/tmpl'
    const remoteP = 'git-remote:github.com/org/p'
    const remoteQ = 'git-remote:github.com/org/q'
    const fromP = dbLateRemote.createAnchorAndThread(
      commitAnchorInput({
        repoCommonDirKey: '/clones/p/.git',
        remoteKeys: [remoteP, remoteTmpl],
        anchorFilePath: 'src/shared.ts'
      }),
      threadInput('sess-p-1')
    )
    const readByQ = dbLateRemote.listAnchorsForRepo('/clones/q/.git', [remoteQ, remoteTmpl])
    expect(readByQ.map((item) => item.anchor.id)).toEqual([fromP.anchor.id])
    expect(readByQ[0]!.remoteKeys).toEqual([remoteP, remoteTmpl])
    expect(dbLateRemote.getAnchorRemotes(fromP.anchor.id)).toEqual([remoteP, remoteTmpl])
    expect(dbLateRemote.countAnchorsForRepo('/clones/r/.git', [remoteQ])).toBe(0)
    expect(dbLateRemote.listAnchorsForRepo('/clones/r/.git', [remoteQ])).toEqual([])
  })

  it('prevents uncommitted (orphaned, index vs working-tree) and edited-in-place folder anchor dedup collisions', () => {
    const db = openDb(createTempDbPath('dedup-discriminators.db'), () => 1_700_000_000_000)

    // 1. Orphaned uncommitted anchor rewrites dedup_key so a new active create at identical coords never attaches to it.
    const originalDraft = db.createAnchorAndThread(
      uncommittedAnchorInput({ id: 'draft-1' }),
      threadInput('sess-draft-1')
    )
    expect(db.markUncommittedAnchorOrphaned(originalDraft.anchor.id, 1_700_000_010_000)).toBe(true)
    expect(db.getAnchorById(originalDraft.anchor.id)?.dedupKey).toBe(
      computeOrphanedAnchorDedupKey('draft-1')
    )
    const freshDraft = db.createAnchorAndThread(
      uncommittedAnchorInput({ id: 'draft-2' }),
      threadInput('sess-draft-2')
    )
    expect(freshDraft.reusedAnchor).toBe(false)
    expect(freshDraft.anchor.id).toBe('draft-2')
    expect(freshDraft.anchor.uncommittedState).toBe('active')

    // 2. index vs working-tree at exact same coordinates stay distinct; identical source + sha256 reuses.
    const indexDraft = db.createAnchorAndThread(
      uncommittedAnchorInput({ id: 'draft-index', uncommittedSource: 'index' }),
      threadInput('sess-draft-index')
    )
    expect(indexDraft.reusedAnchor).toBe(false)
    expect(indexDraft.anchor.id).toBe('draft-index')

    const reusedWorkingTree = db.createAnchorAndThread(
      uncommittedAnchorInput(),
      threadInput('sess-draft-2b')
    )
    expect(reusedWorkingTree.reusedAnchor).toBe(true)
    expect(reusedWorkingTree.anchor.id).toBe('draft-2')

    const editedWorkingTree = db.createAnchorAndThread(
      uncommittedAnchorInput({ id: 'draft-3', selectedLinesSha256: SHA256_LINES_ALT }),
      threadInput('sess-draft-3')
    )
    expect(editedWorkingTree.reusedAnchor).toBe(false)
    expect(editedWorkingTree.anchor.id).toBe('draft-3')

    // 3. Folder anchor edited in place (same file/range, different selectedLinesSha256) never collides with stale anchor.
    const folderV1 = db.createAnchorAndThread(
      folderAnchorInput({ id: 'folder-v1', remoteKeys: [REMOTE_ORG] }),
      threadInput('sess-folder-v1')
    )
    const folderV2 = db.createAnchorAndThread(
      folderAnchorInput({
        id: 'folder-v2',
        selectedRawText: '# V2',
        selectedLinesSha256: SHA256_LINES_ALT
      }),
      threadInput('sess-folder-v2')
    )
    expect(folderV1.remoteKeys).toEqual([])
    expect(folderV2.reusedAnchor).toBe(false)
    expect(folderV2.anchor.id).toBe('folder-v2')
    expect(db.backfillAnchorRemotes([folderV1.anchor.id], [REMOTE_ORG])).toBe(0)
  })

  it('handles empty and >1000 remoteKeys cleanly in repo queries', () => {
    const db = openDb(createTempDbPath('remote-keys-arity.db'))
    const { anchor } = db.createAnchorAndThread(commitAnchorInput(), threadInput('sess-arity'))

    expect(db.countAnchorsForRepo('/clones/clone-a/.git', [])).toBe(1)
    expect(db.listAnchorsForRepo('/clones/clone-a/.git', [])).toHaveLength(1)
    const manyRemotes = Array.from({ length: 1200 }, (_, i) => `git-remote:example.com/org/r-${i}`)
    manyRemotes[1150] = REMOTE_ORG
    expect(db.countAnchorsForRepo('/clones/other/.git', manyRemotes)).toBe(1)
    expect(
      db.listAnchorsForRepo('/clones/other/.git', manyRemotes).map((item) => item.anchor.id)
    ).toEqual([anchor.id])
  })

  it('atomically merges threads (preserving parent_thread_id), history, and remotes on reanchor and promotion collisions while cascading stale tracking', () => {
    const dbPath = createTempDbPath('merge.db')
    const db = openDb(dbPath, () => 1_700_000_000_000)

    const targetB = db.createAnchorAndThread(
      commitAnchorInput({
        id: 'anchor-b',
        originCommitSha: COMMIT_B,
        anchorFilePath: 'src/target.ts',
        startLine: 20,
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
      trackingInput(targetB.anchor.id, '/clones/clone-a/.git', 'refs/heads/main', COMMIT_B, 500, {
        trackingFilePath: 'src/target.ts',
        trackingStartLine: 20,
        trackingEndLine: 22
      }),
      EMPTY_PREDICATES
    )

    const sourceA = db.createAnchorAndThread(
      commitAnchorInput({
        id: 'anchor-a',
        remoteKeys: [REMOTE_ME],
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
      trackingInput(sourceA.anchor.id, '/clones/clone-a/.git', 'refs/heads/main', COMMIT_A, 400, {
        trackingFilePath: 'src/source.ts',
        trackingStartLine: 5,
        trackingEndLine: 7
      }),
      EMPTY_PREDICATES
    )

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
      selectedLinesSha256: SHA256_LINES,
      updatedAt: 1_700_000_200_000
    })

    expect(reanchorResult!.anchor.id).toBe(targetB.anchor.id)
    expect(reanchorResult!.mergedFromAnchorId).toBe(sourceA.anchor.id)
    expect(reanchorResult!.remoteKeys).toEqual([REMOTE_ME, REMOTE_ORG, REMOTE_EXTRA])
    expect(db.getAnchorById(sourceA.anchor.id)).toBeNull()
    expect(
      db
        .listThreadsForAnchor(targetB.anchor.id)
        .map((t) => ({ id: t.id, parent: t.parentThreadId }))
    ).toEqual([
      { id: 'thread-b-root', parent: null },
      { id: 'thread-a-root', parent: null },
      { id: 'thread-a-child', parent: 'thread-a-root' },
      { id: 'thread-a-grandchild', parent: 'thread-a-child' }
    ])
    expect(reanchorResult!.anchor.reanchoredHistory.map((h) => h.previousAnchorFilePath)).toEqual([
      'src/oldest.ts',
      'src/legacy.ts',
      'src/source.ts'
    ])
    expect(db.listTrunkTrackingForAnchor(sourceA.anchor.id, '/clones/clone-a/.git')).toEqual([])
    expect(db.listTrunkTrackingForAnchor(targetB.anchor.id, '/clones/clone-a/.git')).toHaveLength(1)

    // Promotion collision onto B also merges cleanly.
    const uncommitted = db.createAnchorAndThread(
      uncommittedAnchorInput({
        id: 'anchor-uncommitted',
        remoteKeys: [],
        anchorFilePath: 'src/target.ts',
        startLine: 20,
        endLine: 22
      }),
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
    expect(promoted!.anchor.id).toBe(targetB.anchor.id)
    expect(promoted!.mergedFromAnchorId).toBe(uncommitted.anchor.id)
    expect(db.getAnchorById(uncommitted.anchor.id)).toBeNull()
    expect(
      db.listThreadsForAnchor(targetB.anchor.id).find((t) => t.id === 'thread-u-child')
        ?.parentThreadId
    ).toBe('thread-u-root')
  })

  it('never modifies inline_chat_anchors during trunk keep-alive and rejects non-commit anchors', () => {
    const db = openDb(createTempDbPath('keepalive-immutable.db'), () => 1_700_000_000_000)
    const created = db.createAnchorAndThread(
      commitAnchorInput({
        repoCommonDirKey: '/clones/main/.git',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000
      }),
      threadInput('sess-keepalive')
    )
    const beforeSnapshot = db.getAnchorById(created.anchor.id)
    expect(beforeSnapshot!.dedupKey).toBe(
      computeInlineChatDedupKey({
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
    )

    expect(
      db.upsertTrunkTracking(
        trackingInput(
          created.anchor.id,
          '/clones/main/.git',
          'refs/heads/main',
          COMMIT_B,
          1_700_000_500_000,
          { trackingFilePath: 'src/renamed.ts', trackingStartLine: 42, trackingEndLine: 44 }
        ),
        EMPTY_PREDICATES
      ).upserted
    ).toBe(true)
    expect(
      db.touchTrunkTracking(
        created.anchor.id,
        '/clones/main/.git',
        'refs/heads/main',
        1_700_000_900_000
      )
    ).toBe(true)
    expect(db.getAnchorById(created.anchor.id)).toEqual(beforeSnapshot)

    // Spec §4.5 Guard #1: non-commit anchors must never receive trunk tracking rows.
    const draft = db.createAnchorAndThread(uncommittedAnchorInput(), threadInput('sess-non-commit'))
    expect(
      db.upsertTrunkTracking(
        trackingInput(
          draft.anchor.id,
          draft.anchor.repoCommonDirKey,
          'refs/heads/main',
          COMMIT_A,
          1_700_000_950_000
        ),
        EMPTY_PREDICATES
      )
    ).toEqual({ upserted: false, tracking: null, evictedBranchRefs: [] })
    expect(db.listTrunkTrackingForAnchor(draft.anchor.id, draft.anchor.repoCommonDirKey)).toEqual(
      []
    )
  })

  it('enforces 9th-row eviction invariants: protects HEAD ancestors, prefers unreachable then oldest, and enforces TOCTOU fail-safe for concurrent inserts and SHA updates', () => {
    const db = openDb(createTempDbPath('eviction.db'))
    const repoKey = '/clones/main/.git'
    const { anchor } = db.createAnchorAndThread(
      commitAnchorInput({ repoCommonDirKey: repoKey }),
      threadInput('sess-evict')
    )

    const seedRows = [
      { branchRef: 'refs/heads/b1-head', sha: makeSha(1), updatedAt: 100 },
      { branchRef: 'refs/heads/b2-reach-old', sha: makeSha(2), updatedAt: 200 },
      { branchRef: 'refs/heads/b3-unreach-old', sha: makeSha(3), updatedAt: 300 },
      { branchRef: 'refs/heads/b4-unreach-new', sha: makeSha(4), updatedAt: 400 },
      { branchRef: 'refs/heads/b5-reach', sha: makeSha(5), updatedAt: 500 },
      { branchRef: 'refs/heads/b6-reach', sha: makeSha(6), updatedAt: 600 },
      { branchRef: 'refs/heads/b7-concurrent-sha', sha: makeSha(7), updatedAt: 60 },
      { branchRef: 'refs/heads/b8-concurrent-insert', sha: makeSha(8), updatedAt: 50 }
    ]
    for (const row of seedRows) {
      db.upsertTrunkTracking(
        trackingInput(anchor.id, repoKey, row.branchRef, row.sha, row.updatedAt),
        EMPTY_PREDICATES
      )
    }

    // Concurrent SHA advance on b7 after precomputation: DB holds makeSha(77) while predicate snapshot holds makeSha(7).
    db.upsertTrunkTracking(
      trackingInput(anchor.id, repoKey, 'refs/heads/b7-concurrent-sha', makeSha(77), 60),
      EMPTY_PREDICATES
    )

    // 9th row insert protects b1-head (HEAD ancestor), b8-concurrent-insert (absent from map),
    // and b7-concurrent-sha (SHA mismatch), evicting unreachable b3-unreach-old before older reachable b2-reach-old.
    const ninth = db.upsertTrunkTracking(
      trackingInput(anchor.id, repoKey, 'refs/remotes/origin/main', makeSha(9), 900),
      {
        headAncestorShas: new Set([makeSha(1)]),
        branchReachableShas: new Set([makeSha(2), makeSha(5), makeSha(6)]),
        evaluatedTrackingShas: new Map([
          ['refs/heads/b1-head', makeSha(1)],
          ['refs/heads/b2-reach-old', makeSha(2)],
          ['refs/heads/b3-unreach-old', makeSha(3)],
          ['refs/heads/b4-unreach-new', makeSha(4)],
          ['refs/heads/b5-reach', makeSha(5)],
          ['refs/heads/b6-reach', makeSha(6)],
          ['refs/heads/b7-concurrent-sha', makeSha(7)]
        ])
      }
    )
    expect(ninth.evictedBranchRefs).toEqual(['refs/heads/b3-unreach-old'])
    const remaining = db.listTrunkTrackingForAnchor(anchor.id, repoKey).map((r) => r.branchRef)
    expect(remaining).toContain('refs/heads/b1-head')
    expect(remaining).toContain('refs/heads/b7-concurrent-sha')
    expect(remaining).toContain('refs/heads/b8-concurrent-insert')
    expect(remaining).toContain('refs/heads/b2-reach-old')
    expect(remaining).not.toContain('refs/heads/b3-unreach-old')

    // When all evaluated rows are HEAD ancestors and remaining rows fail TOCTOU snapshot check, evict 0 rows.
    const protectedAll = db.upsertTrunkTracking(
      trackingInput(anchor.id, repoKey, 'refs/heads/b10-extra', makeSha(10), 1000),
      {
        headAncestorShas: new Set([
          makeSha(1),
          makeSha(2),
          makeSha(4),
          makeSha(5),
          makeSha(6),
          makeSha(9)
        ]),
        branchReachableShas: new Set(),
        evaluatedTrackingShas: new Map([
          ['refs/heads/b1-head', makeSha(1)],
          ['refs/heads/b2-reach-old', makeSha(2)],
          ['refs/heads/b4-unreach-new', makeSha(4)],
          ['refs/heads/b5-reach', makeSha(5)],
          ['refs/heads/b6-reach', makeSha(6)],
          ['refs/remotes/origin/main', makeSha(9)]
        ])
      }
    )
    expect(protectedAll.evictedBranchRefs).toEqual([])
    expect(db.listTrunkTrackingForAnchor(anchor.id, repoKey)).toHaveLength(9)
  })

  it('enforces per-anchor thread tree integrity, keeps anchor on partial thread delete, and cascades on final thread or anchor delete', () => {
    const dbPath = createTempDbPath('cascade.db')
    const db = openDb(dbPath)
    const { anchor, thread: t1 } = db.createAnchorAndThread(
      commitAnchorInput({ remoteKeys: [REMOTE_ORG, REMOTE_ME] }),
      threadInput('sess-1', { id: 'thread-1' })
    )
    const { anchor: otherAnchor, thread: otherThread } = db.createAnchorAndThread(
      commitAnchorInput({ anchorFilePath: 'src/other.ts' }),
      threadInput('sess-other', { id: 'thread-other' })
    )

    // Reject self-parent, nonexistent parent, and cross-anchor parentThreadId.
    expect(() =>
      db.createThreadOnAnchor(
        anchor.id,
        threadInput('sess-self', { id: 'thread-self', parentThreadId: 'thread-self' })
      )
    ).toThrow(/cannot reference itself/i)
    expect(() =>
      db.createThreadOnAnchor(
        anchor.id,
        threadInput('sess-missing-parent', { parentThreadId: 'nonexistent-parent' })
      )
    ).toThrow(/does not belong/i)
    expect(() =>
      db.createThreadOnAnchor(
        anchor.id,
        threadInput('sess-cross-anchor', { parentThreadId: otherThread.id })
      )
    ).toThrow(/does not belong/i)

    const { thread: t2 } = db.createThreadOnAnchor(
      anchor.id,
      threadInput('sess-2', { id: 'thread-2', parentThreadId: t1.id, forkKind: 'native-fork' })
    )
    db.upsertTrunkTracking(
      trackingInput(anchor.id, '/clones/clone-a/.git', 'refs/heads/main', COMMIT_A, 100),
      EMPTY_PREDICATES
    )

    // Deleting t1 keeps anchor and sets t2.parentThreadId to null (proves PRAGMA foreign_keys = ON).
    const firstDelete = db.deleteThread(t1.id)
    expect(firstDelete.deleted).toBe(true)
    expect(firstDelete.anchorDeleted).toBe(false)
    expect(db.getThreadById(t2.id)?.parentThreadId).toBeNull()
    expect(db.getAnchorRemotes(anchor.id)).toEqual([REMOTE_ME, REMOTE_ORG])
    expect(db.listTrunkTrackingForAnchor(anchor.id, '/clones/clone-a/.git')).toHaveLength(1)

    // Deleting the last thread removes the anchor and cascades remotes + tracking.
    const finalDelete = db.deleteThreadBySessionId('sess-2')
    expect(finalDelete.deleted).toBe(true)
    expect(finalDelete.anchorDeleted).toBe(true)
    expect(db.getAnchorById(anchor.id)).toBeNull()

    // deleteAnchor removes the anchor and cascades its threads, remotes, and tracking.
    db.upsertTrunkTracking(
      trackingInput(otherAnchor.id, '/clones/clone-a/.git', 'refs/heads/main', COMMIT_A, 100, {
        trackingFilePath: 'src/other.ts'
      }),
      EMPTY_PREDICATES
    )
    expect(db.deleteAnchor(otherAnchor.id)).toMatchObject({
      deleted: true,
      deletedThreadIds: [otherThread.id],
      deletedSessionIds: ['sess-other']
    })
    expect(db.listAllThreadSessionIds()).toEqual([])

    const raw = new SyncDatabase(dbPath, { readonly: true })
    try {
      expect(
        raw.prepare('SELECT COUNT(*) AS count FROM inline_chat_anchor_remotes').get()?.count
      ).toBe(0)
      expect(
        raw.prepare('SELECT COUNT(*) AS count FROM inline_chat_anchor_tracking').get()?.count
      ).toBe(0)
    } finally {
      raw.close()
    }
  })

  it('writes immutable db_created_at once, respects read-only write-floor without modifying journal_mode or schema_meta, and fails closed when db_created_at is absent', () => {
    const dbPath = createTempDbPath('watermark-and-floor.db')
    const initialWatermark = 1_700_000_111_222

    const firstOpen = InlineChatDatabase.open(dbPath, { now: () => initialWatermark })
    expect(firstOpen.isOpen()).toBe(true)
    expect(firstOpen.checkIntegrity()).toBe(true)
    expect(firstOpen.getDbCreatedAt()).toBe(initialWatermark)
    firstOpen.createAnchorAndThread(
      commitAnchorInput({ remoteKeys: [] }),
      threadInput('sess-watermark')
    )
    firstOpen.close()
    expect(firstOpen.isOpen()).toBe(false)

    // Reopen at a much later timestamp: db_created_at stays identical.
    const secondOpen = InlineChatDatabase.open(dbPath, { now: () => 1_900_000_999_999 })
    expect(secondOpen.getDbCreatedAt()).toBe(initialWatermark)
    expect(secondOpen.schemaAccess).toBe('current')
    expect(secondOpen.readOnly).toBe(false)
    secondOpen.close()

    // Simulate a newer build raising the write floor, switching journal_mode to delete, and having no db_created_at.
    const raw = new SyncDatabase(dbPath)
    try {
      expect(raw.pragma('journal_mode', { simple: true })).toBe('wal')
      expect(raw.pragma('user_version', { simple: true })).toBe(1)
      expect(
        raw.prepare("SELECT value FROM schema_meta WHERE key = 'write_floor'").get()?.value
      ).toBe(1)
      expect(
        raw
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inline_chat_schema_meta'"
          )
          .get()
      ).toBeUndefined()

      const futureBreaking: SqliteMigration = {
        raisesWriteFloor: true,
        sql: 'ALTER TABLE inline_chat_threads ADD COLUMN future_required TEXT NOT NULL DEFAULT ""'
      }
      expect(migrateSqliteSchema(raw, [...INLINE_CHAT_MIGRATIONS, futureBreaking])).toBe('current')
      raw.prepare("DELETE FROM schema_meta WHERE key = 'db_created_at'").run()
      raw.pragma('journal_mode = DELETE')
    } finally {
      raw.close()
    }

    const readOnlyDb = openDb(dbPath, () => 2_000_000_000_000)
    expect(readOnlyDb.schemaAccess).toBe('read-only')
    expect(readOnlyDb.readOnly).toBe(true)
    // Fail closed with null (never 0) when db_created_at is absent on a read-only database.
    expect(readOnlyDb.getDbCreatedAt()).toBeNull()
    expect(readOnlyDb.listAllThreadSessionIds()).toEqual(['sess-watermark'])
    // listAnchorsForRepo with missing remotes stays a safe read-only no-op (no throw, no write).
    const listedReadOnly = readOnlyDb.listAnchorsForRepo('/clones/clone-a/.git', [REMOTE_ORG])
    expect(listedReadOnly).toHaveLength(1)
    expect(listedReadOnly[0]!.remoteKeys).toEqual([])
    expect(() =>
      readOnlyDb.createAnchorAndThread(commitAnchorInput(), threadInput('sess-blocked'))
    ).toThrow(InlineChatDatabaseReadOnlyError)
    readOnlyDb.close()

    // Confirm open() did not flip journal_mode to WAL or insert db_created_at on the read-only file.
    const verifyRaw = new SyncDatabase(dbPath, { readonly: true })
    try {
      expect(verifyRaw.pragma('journal_mode', { simple: true })).toBe('delete')
      expect(
        verifyRaw.prepare("SELECT value FROM schema_meta WHERE key = 'db_created_at'").get()
      ).toBeUndefined()
    } finally {
      verifyRaw.close()
    }
  })

  it('prevents dedup_key delimiter collisions, advances uncommitted base, and no-ops on self-reanchor and invalid tracking branchRef', () => {
    const baseDedup = {
      anchorKind: 'commit' as const,
      originCommitSha: COMMIT_A,
      baseCommitSha: null,
      ownerWorktreeKey: null,
      startLine: 1,
      startCol: 1,
      endLine: 1,
      endCol: 2,
      selectedVisibleText: null,
      visibleTextOccurrence: null
    }
    expect(
      computeInlineChatDedupKey({ ...baseDedup, repoCommonDirKey: 'repo|a', anchorFilePath: 'b' })
    ).not.toBe(
      computeInlineChatDedupKey({ ...baseDedup, repoCommonDirKey: 'repo', anchorFilePath: 'a|b' })
    )

    const db = openDb(createTempDbPath('invariants.db'), () => 1_700_000_000_000)
    const draft = db.createAnchorAndThread(
      uncommittedAnchorInput({ uncommittedSource: 'index' }),
      threadInput('sess-meta')
    )
    const advanced = db.advanceUncommittedAnchorBase({
      anchorId: draft.anchor.id,
      newBaseCommitSha: COMMIT_B,
      updatedAt: 1_700_000_030_000
    })
    expect(advanced!.anchor.baseCommitSha).toBe(COMMIT_B)
    expect(advanced!.anchor.dedupKey).not.toBe(draft.anchor.dedupKey)

    // No-op self-reanchor must not append redundant history or clear valid tracking rows.
    const commit = db.createAnchorAndThread(commitAnchorInput(), threadInput('sess-self-reanchor'))
    db.upsertTrunkTracking(
      trackingInput(commit.anchor.id, '/clones/clone-a/.git', 'refs/heads/main', COMMIT_A, 100),
      EMPTY_PREDICATES
    )
    const noopReanchor = db.reanchorAnchor({
      anchorId: commit.anchor.id,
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
      selectedRawText: commit.anchor.selectedRawText,
      selectedVisibleText: null,
      visibleTextOccurrence: null,
      selectedLinesSha256: SHA256_LINES,
      updatedAt: 1_700_000_050_000
    })
    expect(noopReanchor!.mergedFromAnchorId).toBeNull()
    expect(noopReanchor!.anchor.reanchoredHistory).toEqual([])
    expect(db.listTrunkTrackingForAnchor(commit.anchor.id, '/clones/clone-a/.git')).toHaveLength(1)

    // Invalid branchRef returns clean no-op instead of throwing SQLite CHECK error.
    expect(
      db.upsertTrunkTracking(
        trackingInput(commit.anchor.id, '/clones/clone-a/.git', 'HEAD', COMMIT_A, 200),
        EMPTY_PREDICATES
      )
    ).toEqual({ upserted: false, tracking: null, evictedBranchRefs: [] })
  })
})
