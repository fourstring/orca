// @orca-isolated-worker -- Owns temporary esbuild bundle and real worker_threads for inline-chat pre-commit cancellation regressions.
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentSessionStatusSummary } from '../../../../shared/agent-session/agent-session-wire'
import {
  AgentSessionRefusalError,
  refuse
} from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import type { AgentSessionConversationView } from '../../../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import type { AgentChildWorkEvidence } from '../../../../shared/agent-status/child-work/agent-status-child-work-evidence'
import {
  type InlineChatDbWorkerClient,
  resetSharedInlineChatDbWorkerClient,
  setSharedInlineChatDbWorkerFactory
} from '../../../inline-chat/db-worker/inline-chat-db-worker-client'
import {
  buildInlineChatDbWorkerBundle,
  makeLocalFolderInlineChatRuntime,
  spawnBundledInlineChatDbWorkerClient
} from '../../../inline-chat/db-worker/inline-chat-db-worker.test-fixture'
import { openInlineChatDatabase } from '../../../inline-chat/inline-chat-database'
import { ensureInlineChatDbCreatedAt } from '../../../inline-chat/inline-chat-database-schema'
import { InlineChatDatabaseReplacedError } from '../../../inline-chat/inline-chat-database-types'
import { runRealCodexSweepShouldDelete } from '../../../inline-chat/inline-chat-git-rename-tracker.test-fixture'
import {
  makeAnchorInput,
  makeEncodedCodexInlineOwner,
  makeInlineRecord,
  QUIET_LOGGER,
  R4_CODEX_ID,
  seedDomainDb
} from '../../../inline-chat/inline-chat-lifecycle-maintenance.test-fixture'
import { sweepOrphanedInlineChatSessions } from '../../../inline-chat/inline-chat-orphan-sweep'
import {
  isInlineChatTranscriptProtected,
  readInlineChatProviderHandleIndex,
  resetInlineChatProviderHandleIndexForTests
} from '../../../inline-chat/inline-chat-provider-handle-index'
import { InlineChatService } from '../../../inline-chat/inline-chat-service'
import { isInlineChatSessionLinkageActive } from '../../../inline-chat/inline-chat-session-deletion'
import type * as StructuredSessionCreateModule from '../../../runtime/rpc/methods/structured-sessions/creation/structured-agent-session-create'
import SyncDatabase from '../../../sqlite/sync-database'
import { spawnWorkerThread } from '../../../worker-threads/worker-thread-spawn'
import { JournalSqlForkCopy } from '../../agent-session-journal/journal-sql-fork-copy'
import type { JournalSqlReaderPool } from '../../agent-session-journal/journal-sql-reader-pool'
import { JournalSqlForkReader } from '../../agent-session-journal/journal-sql-reader-reservations'
import type { ReaderSlot } from '../../agent-session-journal/journal-sql-reader-slot'
import type { StructuredAgentSessionHost } from '../host/structured-agent-session-host'
import type { StructuredAgentSessionStatusFeedDeps } from './structured-agent-session-status-feed-deps'
import {
  StructuredAgentSessionStatusOwnership,
  type StructuredAgentSessionStatusSink
} from './structured-agent-session-status-ownership'

type PrepareCreateFn =
  typeof StructuredSessionCreateModule.prepareStructuredAgentSessionCreateForWorktree
type CommitCreateFn = typeof StructuredSessionCreateModule.commitStructuredAgentSessionCreate
const { prepareCreateState, commitCreateState } = vi.hoisted(() => {
  const prepareState: { override: PrepareCreateFn | null } = { override: null }
  const commitState: { override: CommitCreateFn | null } = { override: null }
  return { prepareCreateState: prepareState, commitCreateState: commitState }
})

vi.mock(
  '../../../runtime/rpc/methods/structured-sessions/creation/structured-agent-session-create',
  async (importOriginal) => {
    const actual = await importOriginal<typeof StructuredSessionCreateModule>()
    return {
      ...actual,
      prepareStructuredAgentSessionCreateForWorktree: (...args: Parameters<PrepareCreateFn>) =>
        prepareCreateState.override
          ? prepareCreateState.override(...args)
          : actual.prepareStructuredAgentSessionCreateForWorktree(...args),
      commitStructuredAgentSessionCreate: (...args: Parameters<CommitCreateFn>) =>
        commitCreateState.override
          ? commitCreateState.override(...args)
          : actual.commitStructuredAgentSessionCreate(...args)
    }
  }
)

const FIRST = {
  executionHostId: 'local',
  wslDistro: null,
  workspaceId: '/w1',
  workspaceKind: 'folder'
} as const
const MOVED = { ...FIRST, workspaceId: '/w2' } as const

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test double; publish reads only sessionId here
const summary = { sessionId: 'session-1' } as AgentSessionStatusSummary

function setup(publish: StructuredAgentSessionStatusSink['publish']) {
  const forget = vi.fn()
  const onSubjectForgotten = vi.fn()
  const sink: StructuredAgentSessionStatusSink = { publish, forget }
  const ownership = new StructuredAgentSessionStatusOwnership(() => ({
    statusSink: () => sink,
    onSubjectForgotten
  }))
  return { ownership, forget, onSubjectForgotten }
}

describe('structured status relocation', () => {
  it('tells readers the old subject is gone after a relocation', () => {
    const { ownership, forget, onSubjectForgotten } = setup(() => {})
    ownership.publish(summary, FIRST)
    expect(onSubjectForgotten).not.toHaveBeenCalled()
    ownership.publish(summary, MOVED)
    expect(forget).toHaveBeenCalledTimes(1)
    expect(onSubjectForgotten).toHaveBeenCalledWith('session-1')
  })

  it('still tells readers when publishing the relocated subject throws, and leaves it not landed', () => {
    let fail = false
    const { ownership, forget, onSubjectForgotten } = setup(() => {
      if (fail) {
        throw new Error('publish failed')
      }
    })
    ownership.publish(summary, FIRST)
    fail = true
    expect(() => ownership.publish(summary, MOVED)).toThrow('publish failed')
    expect(forget).toHaveBeenCalledTimes(1)
    expect(onSubjectForgotten).toHaveBeenCalledWith('session-1')
    expect(ownership.matchesLocation('session-1', MOVED)).toBe(false)
  })
})

describe('inline-chat status sink and child-work isolation', () => {
  it('never lands inline-chat parent rows or child subagent work in statusSink', () => {
    const publishedParents: string[] = []
    const publishedChildWork: string[] = []
    const sink: StructuredAgentSessionStatusSink = {
      publish: (published) => {
        publishedParents.push(published.sessionId)
      },
      forget: () => {},
      publishChildWork: (subject) => {
        publishedChildWork.push(subject.sessionId)
      }
    }
    const ownership = new StructuredAgentSessionStatusOwnership(() => ({
      statusSink: () => sink
    }))

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test double; publish reads only sessionId and purpose here
    const inlineSummary = {
      sessionId: 'inline-1',
      purpose: 'inline-chat'
    } as AgentSessionStatusSummary
    ownership.publish(inlineSummary, FIRST)
    expect(publishedParents).toEqual([])
    expect(ownership.matchesLocation('inline-1', FIRST)).toBe(false)

    const evidence: AgentChildWorkEvidence[] = [
      {
        type: 'live',
        observedAt: 1_800_000_000_000,
        child: {
          handle: { idKind: 'task_id', id: 'subagent-1' },
          kind: 'agent',
          residency: 'foreground',
          state: 'working',
          stoppable: true
        }
      }
    ]
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow session fixture for child-work establishment isolation test
    const session = {
      params: { location: FIRST, provider: 'claude' as const }
    } as NonNullable<ReturnType<StructuredAgentSessionStatusFeedDeps['sessions']['get']>>
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow status feed deps fixture exercising child-work isolation for inline-chat.
    const deps = {
      sessions: new Map([['inline-1', session]]),
      getConversation: () =>
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow conversation fixture carrying purpose and fence
        ({
          sessionId: 'inline-1',
          purpose: 'inline-chat',
          currentFence: 1
        }) as AgentSessionConversationView,
      rowRetired: () => false,
      now: () => 1_800_000_000_000,
      logger: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} }
    } as unknown as StructuredAgentSessionStatusFeedDeps

    let admitted = false
    ownership.publishChildWorkAfterWrites(deps, 'inline-1', evidence, undefined, (liveSession) => {
      admitted = ownership.admitChildWork(deps, 'inline-1', liveSession, evidence)
    })

    expect(admitted).toBe(true)
    expect(ownership.childWorkOpen('inline-1')).toBe(true)
    expect(ownership.matchesLocation('inline-1', FIRST)).toBe(false)
    expect(ownership.readChildWork('inline-1')).toBeUndefined()
    expect(publishedParents).toEqual([])
    expect(publishedChildWork).toEqual([])
  })
})

describe('Stage 2 R3 P2-11 inline-chat pre-commit cancellation preservation', () => {
  let bundleRoot = ''
  let workerBundlePath = ''
  const tempDirs: string[] = []
  const clients: InlineChatDbWorkerClient[] = []
  const services: InlineChatService[] = []

  beforeAll(async () => {
    const built = await buildInlineChatDbWorkerBundle('orca-r3-p2-11-bundle-')
    bundleRoot = built.bundleRoot
    workerBundlePath = built.workerBundlePath
  })

  afterEach(async () => {
    prepareCreateState.override = null
    commitCreateState.override = null
    for (const service of services.splice(0)) {
      await service.dispose()
    }
    for (const client of clients.splice(0)) {
      client.dispose()
      await client.retired()
    }
    resetSharedInlineChatDbWorkerClient()
    setSharedInlineChatDbWorkerFactory(null)
    resetInlineChatProviderHandleIndexForTests()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  afterAll(() => {
    if (bundleRoot) {
      rmSync(bundleRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  it('P2-11: pre-commit cancellation wins over concurrent preparation refusal and survives JournalSqlForkCopy release failure across create, fork, and branch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-r3-p2-11-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'inline-chats.db')
    const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
    clients.push(client)
    const seededDb = openInlineChatDatabase(dbPath, { now: () => 10_000 })
    const seeded = seededDb.createAnchorAndThread(makeAnchorInput(3), {
      sessionId: 'source-p11',
      forkKind: 'root',
      originWorkspaceId: `folder::${dir}`,
      originWorktreeIdentityKey: 'wt2:local:folder-1',
      title: 'Source'
    })
    seededDb.close()

    const sourceRecord = makeInlineRecord('source-p11')
    const commitSpy = vi.fn(
      async (): ReturnType<CommitCreateFn> =>
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: commitCreateSpy is asserted never called in this pre-commit cancellation test.
        ({ ok: true, replayed: false }) as Awaited<ReturnType<CommitCreateFn>>
    )
    commitCreateState.override = commitSpy
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal host fixture for create/fork/branch cancellation checks.
    const host = {
      deps: {
        store: {
          getRecord: (id: string) => (id === 'source-p11' ? sourceRecord : null),
          getConversation: () => null
        },
        journalDatabase: { stateDirectory: dir }
      },
      serializeCreateIntent: async (_k: string, _e: unknown, work: () => Promise<unknown>) =>
        work(),
      journalReads: async () => ({
        contextFloor: async () => null,
        canonicalItemId: async (id: string) => id,
        visitItems: async () => {},
        input: async () => ({ results: [] })
      })
    } as unknown as StructuredAgentSessionHost

    const service = new InlineChatService({
      runtime: makeLocalFolderInlineChatRuntime(dir),
      dbPath,
      domainDbPath: null,
      dbWorkerClient: client,
      ensureHost: async () => host,
      now: () => 11_000,
      logger: QUIET_LOGGER
    })
    services.push(service)

    const invokeFlow = (
      flow: 'create' | 'fork' | 'branch',
      signal: AbortSignal,
      opId: string
    ): Promise<unknown> => {
      if (flow === 'create') {
        return service.create(
          {
            anchorId: seeded.anchor.id,
            worktree: `folder::${dir}`,
            agent: 'claude',
            clientOperationId: opId
          },
          undefined,
          { signal }
        )
      }
      if (flow === 'fork') {
        return service.fork(
          {
            worktree: `folder::${dir}`,
            sourceThreadId: seeded.thread.id,
            throughItemId: 'item-1',
            clientOperationId: opId
          },
          undefined,
          { signal }
        )
      }
      return service.branchInWorkspace(
        {
          worktree: `folder::${dir}`,
          sourceThreadId: seeded.thread.id,
          clientOperationId: opId
        },
        undefined,
        { signal }
      )
    }

    for (const flow of ['create', 'fork', 'branch'] as const) {
      const ctrl = new AbortController()
      prepareCreateState.override = async () => {
        ctrl.abort()
        throw new AgentSessionRefusalError(
          refuse(
            'structured_agent_session_unsupported',
            { reason: 'hostUnsupported' },
            'precommit refusal'
          )
        )
      }
      await expect(invokeFlow(flow, ctrl.signal, `refusal-${flow}`)).rejects.toMatchObject({
        name: 'AbortError'
      })
    }

    for (const flow of ['create', 'fork', 'branch'] as const) {
      const ctrl = new AbortController()
      const slotRelease = vi.fn()
      const releaseSource = vi.fn(async () => {})
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: reader slot double exercising real JournalSqlForkReader + JournalSqlForkCopy.
      const slot = {
        request: async (req: { kind: string }) => {
          if (req.kind === 'fork-next') {
            return { type: 'fork-next', result: { kind: 'progress', sourceReleased: true } }
          }
          if (req.kind === 'fork-release') {
            throw new Error('reader gone')
          }
          throw new Error(`unexpected ${req.kind}`)
        }
      } as unknown as ReaderSlot
      const reader = new JournalSqlForkReader(slot, 1, slotRelease, 'source-p11')
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: reader pool double supplying the real JournalSqlForkReader.
      const pool = { prepareFork: async () => reader } as unknown as JournalSqlReaderPool
      const forkCopy = await JournalSqlForkCopy.capture(
        pool,
        {
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: JournalSqlForkCopy.capture forwards input opaquely to prepareFork.
          source: { sessionId: 'source-p11', throughItemId: 'item-1' } as never
        },
        releaseSource,
        () => {}
      )
      prepareCreateState.override = async () => {
        ctrl.abort()
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: pre-commit cancellation only reads attachParams.fork.prepared.close() before throwing AbortError.
        return {
          host,
          attachParams: { fork: { prepared: forkCopy } },
          tab: null
        } as unknown as Awaited<ReturnType<PrepareCreateFn>>
      }
      await expect(invokeFlow(flow, ctrl.signal, `release-${flow}`)).rejects.toMatchObject({
        name: 'AbortError'
      })
      expect(slotRelease).toHaveBeenCalledTimes(1)
      expect(releaseSource).toHaveBeenCalledTimes(1)
    }

    expect(commitSpy).not.toHaveBeenCalled()
    expect(isInlineChatSessionLinkageActive('source-p11')).toBe(false)
    const renamed = await service.renameThread({ threadId: seeded.thread.id, title: 'Healthy' })
    expect(renamed.thread.title).toBe('Healthy')
  })

  it('Stage 2 R4 P1-2, P1-4, P2-5: fails closed on duplicate purpose keys, impossible WSL distros, and NUL/control provider IDs in real worker and sweep', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-r4-p1-2-4-5-'))
    tempDirs.push(dir)
    setSharedInlineChatDbWorkerFactory(() =>
      spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
    )
    const localTarget = { agent: 'codex', filePath: `/sessions/rollout-${R4_CODEX_ID}.jsonl` }
    const wslUbuntu = {
      agent: 'codex',
      filePath: `\\\\wsl$\\Ubuntu\\sessions\\rollout-${R4_CODEX_ID}.jsonl`
    }
    const wslDebian = {
      agent: 'codex',
      filePath: `\\\\wsl$\\Debian\\sessions\\rollout-${R4_CODEX_ID}.jsonl`
    }
    const encodedStr = JSON.stringify(makeEncodedCodexInlineOwner('sess-dup'))
    const dupPath = join(dir, 'dup-purpose.db')
    seedDomainDb(dupPath, [['sess-dup', `{"purpose":null,${encodedStr.slice(1)}`]])
    expect({
      readable: (await readInlineChatProviderHandleIndex(dupPath)).readable,
      protected: await isInlineChatTranscriptProtected(localTarget, dupPath),
      shouldDelete: await runRealCodexSweepShouldDelete(join(dir, 'sw-dup'), dupPath)
    }).toEqual({ readable: false, protected: true, shouldDelete: false })

    const nonInline = makeEncodedCodexInlineOwner('sess-normal')
    delete nonInline.purpose
    const normalPath = join(dir, 'normal-non-inline.db')
    seedDomainDb(normalPath, [['sess-normal', JSON.stringify(nonInline)]])
    expect({
      readable: (await readInlineChatProviderHandleIndex(normalPath)).readable,
      protected: await isInlineChatTranscriptProtected(localTarget, normalPath),
      shouldDelete: await runRealCodexSweepShouldDelete(join(dir, 'sw-norm'), normalPath)
    }).toEqual({ readable: true, protected: false, shouldDelete: true })

    for (const [i, badDistro] of ['Ubuntu/subdir', 'Ubuntu\\bad', '.', '..'].entries()) {
      const p = join(dir, `bad-distro-${i}.db`)
      const base = makeEncodedCodexInlineOwner('sess-distro')
      seedDomainDb(p, [
        [
          'sess-distro',
          JSON.stringify({ ...base, location: { ...Object(base.location), wslDistro: badDistro } })
        ]
      ])
      expect({
        local: await isInlineChatTranscriptProtected(localTarget, p),
        wsl: await isInlineChatTranscriptProtected(wslUbuntu, p),
        shouldDelete: await runRealCodexSweepShouldDelete(join(dir, `sw-d-${i}`), p)
      }).toEqual({ local: true, wsl: true, shouldDelete: false })
    }
    const ubuntuPath = join(dir, 'ubuntu-only.db')
    const ubuntuOwner = makeEncodedCodexInlineOwner('sess-ubuntu')
    seedDomainDb(ubuntuPath, [
      [
        'sess-ubuntu',
        JSON.stringify({
          ...ubuntuOwner,
          location: { ...Object(ubuntuOwner.location), wslDistro: 'Ubuntu' }
        })
      ]
    ])
    expect({
      ubuntu: await isInlineChatTranscriptProtected(wslUbuntu, ubuntuPath),
      debian: await isInlineChatTranscriptProtected(wslDebian, ubuntuPath)
    }).toEqual({ ubuntu: true, debian: false })

    for (const [i, poisonedId] of [`${R4_CODEX_ID}\u0000`, `${R4_CODEX_ID}\x1f`].entries()) {
      const p = join(dir, `poison-id-${i}.db`)
      seedDomainDb(p, [
        ['sess-poison', JSON.stringify(makeEncodedCodexInlineOwner('sess-poison', poisonedId))]
      ])
      expect({
        readable: (await readInlineChatProviderHandleIndex(p)).readable,
        protected: await isInlineChatTranscriptProtected(localTarget, p),
        shouldDelete: await runRealCodexSweepShouldDelete(join(dir, `sw-p-${i}`), p)
      }).toEqual({ readable: false, protected: true, shouldDelete: false })
    }
  })

  it('Stage 2 R4 P1-3: rejects NUL-truncated and fractional db_created_at watermarks across deleteThread, orphan sweep, open, and ensure without overwriting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-r4-p1-3-'))
    tempDirs.push(dir)
    const shapes = [
      { name: 'hex-nul-int', textSchema: false, value: '0x2710\u000090000' },
      { name: 'dec-nul-text', textSchema: true, value: '10000\u000090000' },
      { name: 'fractional-real', textSchema: false, value: 0.01 }
    ] as const
    for (const shape of shapes) {
      for (const retireWorker of [false, true]) {
        for (const swapSession of [false, true]) {
          const dbPath = join(dir, `${shape.name}-${retireWorker}-${swapSession}.db`)
          const seeded = openInlineChatDatabase(dbPath, { now: () => 10_000 })
          const created = seeded.createAnchorAndThread(makeAnchorInput(1), {
            sessionId: 'source',
            forkKind: 'root',
            originWorkspaceId: 'ws-1',
            originWorktreeIdentityKey: 'wt2:local:ws-1',
            title: 'keep'
          })
          seeded.close()
          if (shape.textSchema) {
            const convert = new SyncDatabase(dbPath)
            try {
              convert.exec(
                'DROP TABLE schema_meta; CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);'
              )
              convert
                .prepare(
                  "INSERT INTO schema_meta (key, value) VALUES ('write_floor', '1'), ('db_created_at', '10000')"
                )
                .run()
            } finally {
              convert.close()
            }
          }
          const { client, getWorker } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
          const liveSweepClient = spawnBundledInlineChatDbWorkerClient(workerBundlePath).client
          let nativeDeletes = 0
          const service = new InlineChatService({
            runtime: makeLocalFolderInlineChatRuntime(dir),
            dbPath,
            domainDbPath: null,
            dbWorkerClient: client,
            deleteOrcaChat: async () => {
              nativeDeletes += 1
              return { outcome: 'deleted' }
            },
            now: () => 10_000,
            logger: QUIET_LOGGER
          })
          try {
            await service.renameThread({ threadId: created.thread.id, title: 'warm' })
            const liveSweepHandle = await liveSweepClient.openDatabase(dbPath, {
              now: () => 10_000
            })
            const ext = new SyncDatabase(dbPath)
            let hexBefore = ''
            try {
              ext
                .prepare("UPDATE schema_meta SET value = ? WHERE key = 'db_created_at'")
                .run(shape.value)
              if (swapSession) {
                ext
                  .prepare('UPDATE inline_chat_threads SET session_id = ? WHERE id = ?')
                  .run('other-session', created.thread.id)
              }
              hexBefore = String(
                ext
                  .prepare(
                    "SELECT hex(CAST(value AS BLOB)) AS h FROM schema_meta WHERE key = 'db_created_at'"
                  )
                  .get()?.h ?? ''
              )
            } finally {
              ext.close()
            }
            if (retireWorker) {
              await getWorker()!.terminate()
              await client.retired()
            }
            const deleteErr = await service.deleteThread({ threadId: created.thread.id }).then(
              () => null,
              (error: unknown) => error
            )
            const orphan = makeInlineRecord('orphan-p1-3', { createdAt: 20_000, updatedAt: 20_000 })
            let liveSweepDeletes = 0
            const liveSweepRes = await sweepOrphanedInlineChatSessions({
              inlineChatDb: liveSweepHandle,
              deleteSession: async () => {
                liveSweepDeletes += 1
                return { outcome: 'deleted' }
              },
              getHost: () => ({
                deps: {
                  store: {
                    readOnly: false,
                    listRecords: () => [orphan],
                    getRecord: (id: string) => (id === orphan.sessionId ? orphan : null),
                    isSessionUnreadable: () => false
                  }
                },
                getSessionSubscriberCount: () => 0
              }),
              now: () => 200_000,
              logger: QUIET_LOGGER
            })
            await liveSweepHandle.close()
            const freshClient = spawnBundledInlineChatDbWorkerClient(workerBundlePath).client
            let freshOpenRejected = false
            try {
              const openErr = await freshClient.openDatabase(dbPath, { now: () => 200_000 }).then(
                async (h) => {
                  await h.close()
                  return null
                },
                (error: unknown) => error
              )
              freshOpenRejected = openErr instanceof InlineChatDatabaseReplacedError
            } finally {
              freshClient.dispose()
              await freshClient.retired()
            }
            const rawCheck = new SyncDatabase(dbPath)
            let ensureRejected = false
            let threadPreserved = false
            let rawUnchanged = false
            try {
              try {
                ensureInlineChatDbCreatedAt(rawCheck, 55_555, 'current')
              } catch (error) {
                ensureRejected = error instanceof InlineChatDatabaseReplacedError
              }
              threadPreserved = Boolean(
                rawCheck
                  .prepare('SELECT 1 FROM inline_chat_threads WHERE id = ?')
                  .get(created.thread.id)
              )
              const hexAfter = String(
                rawCheck
                  .prepare(
                    "SELECT hex(CAST(value AS BLOB)) AS h FROM schema_meta WHERE key = 'db_created_at'"
                  )
                  .get()?.h ?? ''
              )
              rawUnchanged = hexBefore.length > 0 && hexAfter === hexBefore
            } finally {
              rawCheck.close()
            }
            expect({
              rejectedReplaced: deleteErr instanceof InlineChatDatabaseReplacedError,
              nativeDeletes,
              threadPreserved,
              liveSweepSkipped: liveSweepRes.skippedReason,
              liveSweepDeletes,
              freshOpenRejected,
              ensureRejected,
              rawUnchanged
            }).toEqual({
              rejectedReplaced: true,
              nativeDeletes: 0,
              threadPreserved: true,
              liveSweepSkipped: 'inline-db-read-failed',
              liveSweepDeletes: 0,
              freshOpenRejected: true,
              ensureRejected: true,
              rawUnchanged: true
            })
          } finally {
            await service.dispose()
            client.dispose()
            await client.retired()
            liveSweepClient.dispose()
            await liveSweepClient.retired()
          }
        }
      }
    }
  })

  it('Stage 2 R4 P2-7: refuses cached read-only entry on mismatched expectedFileIdentity before write-capable refresh can write db_created_at', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-r4-p2-7-'))
    tempDirs.push(dir)
    const p27Path = join(dir, 'p2-7-cached-ro.db')
    const otherPath = join(dir, 'p2-7-other.db')
    const seedRo = new SyncDatabase(p27Path)
    try {
      seedRo.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      seedRo.prepare("INSERT INTO schema_meta (key, value) VALUES ('write_floor', '100')").run()
      seedRo.exec('PRAGMA user_version = 100')
    } finally {
      seedRo.close()
    }
    const seedOther = new SyncDatabase(otherPath)
    seedOther.close()
    const otherStat = statSync(otherPath, { bigint: true })
    const otherDevIno = `${otherStat.dev.toString()}:${otherStat.ino.toString()}`
    const actualStat = statSync(p27Path, { bigint: true })
    const actualDevIno = `${actualStat.dev.toString()}:${actualStat.ino.toString()}`

    const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
    clients.push(client)
    const cachedRo = await client.openDatabase(p27Path, { now: () => 10_000 })
    const lower = new SyncDatabase(p27Path)
    try {
      lower.exec('PRAGMA user_version = 1')
      lower.prepare("UPDATE schema_meta SET value = '1' WHERE key = 'write_floor'").run()
    } finally {
      lower.close()
    }
    await expect(
      client.openDatabaseIfExists(p27Path, { expectedFileIdentity: otherDevIno, now: () => 77_111 })
    ).rejects.toBeInstanceOf(InlineChatDatabaseReplacedError)
    const verifyMeta = new SyncDatabase(p27Path, { readonly: true, fileMustExist: true })
    try {
      expect(verifyMeta.prepare('SELECT key, value FROM schema_meta ORDER BY key').all()).toEqual([
        { key: 'write_floor', value: '1' }
      ])
    } finally {
      verifyMeta.close()
    }
    const upgraded = await client.openDatabaseIfExists(p27Path, {
      expectedFileIdentity: actualDevIno,
      now: () => 10_000
    })
    expect(upgraded?.readOnly).toBe(false)
    expect(await upgraded?.getDbCreatedAt()).toBe(10_000)
    await upgraded?.close()
    await cachedRo.close()
  })

  it('Stage 1 R9 P2-1: refuses uncached expectedOpenGeneration-fenced requests before mutating journal_mode or schema_meta', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-r9-p2-1-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'p2-1-uncached-gen.db')
    const seed = new SyncDatabase(dbPath)
    try {
      seed.exec(
        "PRAGMA journal_mode = DELETE; CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO schema_meta (key, value) VALUES ('write_floor', '100'); PRAGMA user_version = 100;"
      )
    } finally {
      seed.close()
    }
    const { client, getWorker } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
    clients.push(client)
    const roHandle = await client.openDatabase(dbPath, { now: () => 10_000 })
    const gen1 = roHandle.openGeneration
    expect(roHandle.readOnly).toBe(true)
    await getWorker()!.terminate()
    await client.retired()
    const lower = new SyncDatabase(dbPath)
    try {
      lower.exec(
        "PRAGMA user_version = 1; UPDATE schema_meta SET value = '1' WHERE key = 'write_floor';"
      )
    } finally {
      lower.close()
    }
    await expect(
      roHandle.refreshOpenState({ expectedOpenGeneration: gen1 })
    ).rejects.toBeInstanceOf(InlineChatDatabaseReplacedError)
    expect(roHandle.fileReplaced).toBe(false)
    await expect(
      roHandle.getThreadBySessionId('any-sess', {
        expectedOpenGeneration: gen1,
        requireWritable: true
      })
    ).rejects.toBeInstanceOf(InlineChatDatabaseReplacedError)
    expect(roHandle.fileReplaced).toBe(false)
    const inspect = new SyncDatabase(dbPath, { readonly: true, fileMustExist: true })
    try {
      expect(String(inspect.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('delete')
      expect(inspect.prepare('SELECT key, value FROM schema_meta ORDER BY key').all()).toEqual([
        { key: 'write_floor', value: '1' }
      ])
    } finally {
      inspect.close()
    }
    const unfenced = await roHandle.refreshOpenState()
    expect({ readOnly: unfenced.readOnly, dbCreatedAt: unfenced.dbCreatedAt }).toEqual({
      readOnly: false,
      dbCreatedAt: 10_000
    })
    await roHandle.close()
  })

  it('Stage 1 R9 P2-2: preserves openState.dbCreatedAt and fileReplaced=false across transient SQLITE_BUSY in WAL and DELETE modes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-r9-p2-2-'))
    tempDirs.push(dir)
    const runBusyCase = async (mode: 'wal' | 'delete') => {
      const dbPath = join(dir, `p2-2-${mode}.db`)
      openInlineChatDatabase(dbPath, { now: () => 10_000 }).close()
      const setup = new SyncDatabase(dbPath)
      try {
        setup.exec(
          `${mode === 'delete' ? 'PRAGMA journal_mode = DELETE;' : ''} PRAGMA user_version = 100; UPDATE schema_meta SET value = '100' WHERE key = 'write_floor';`
        )
      } finally {
        setup.close()
      }
      const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
      clients.push(client)
      const handle = await client.openDatabase(dbPath, { now: () => 10_000 })
      const blocker = new SyncDatabase(dbPath)
      try {
        blocker.exec(
          mode === 'wal'
            ? "PRAGMA user_version = 0; UPDATE schema_meta SET value = '0' WHERE key = 'write_floor'; BEGIN IMMEDIATE; UPDATE schema_meta SET value = '0' WHERE key = 'write_floor';"
            : 'BEGIN EXCLUSIVE'
        )
        const busyErr = await handle.refreshOpenState().then(
          () => null,
          (error: unknown) => error
        )
        blocker.exec('ROLLBACK')
        const fileReplacedAfterBusy = handle.fileReplaced
        const recovered = await handle.refreshOpenState()
        return {
          busyMatched: busyErr instanceof Error && /locked|busy/i.test(busyErr.message),
          busyIsReplaced: busyErr instanceof InlineChatDatabaseReplacedError,
          fileReplacedAfterBusy,
          fileReplacedAfterRecover: handle.fileReplaced,
          recoveredReadOnly: recovered.readOnly,
          recoveredCreatedAt: recovered.dbCreatedAt
        }
      } finally {
        if (blocker.isTransaction) {
          blocker.exec('ROLLBACK')
        }
        blocker.close()
        await handle.close()
      }
    }
    expect(await Promise.all([runBusyCase('wal'), runBusyCase('delete')])).toEqual([
      {
        busyMatched: true,
        busyIsReplaced: false,
        fileReplacedAfterBusy: false,
        fileReplacedAfterRecover: false,
        recoveredReadOnly: false,
        recoveredCreatedAt: 10_000
      },
      {
        busyMatched: true,
        busyIsReplaced: false,
        fileReplacedAfterBusy: false,
        fileReplacedAfterRecover: false,
        recoveredReadOnly: true,
        recoveredCreatedAt: 10_000
      }
    ])
  })
})
