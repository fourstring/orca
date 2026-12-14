// @orca-isolated-worker -- Owns temporary esbuild bundle and real worker_threads for inline-chat pre-commit cancellation regressions.
import { mkdtempSync, rmSync } from 'node:fs'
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
import type { InlineChatDbWorkerClient } from '../../../inline-chat/db-worker/inline-chat-db-worker-client'
import {
  buildInlineChatDbWorkerBundle,
  makeLocalFolderInlineChatRuntime,
  spawnBundledInlineChatDbWorkerClient
} from '../../../inline-chat/db-worker/inline-chat-db-worker.test-fixture'
import { openInlineChatDatabase } from '../../../inline-chat/inline-chat-database'
import {
  makeAnchorInput,
  makeInlineRecord,
  QUIET_LOGGER
} from '../../../inline-chat/inline-chat-lifecycle-maintenance.test-fixture'
import { InlineChatService } from '../../../inline-chat/inline-chat-service'
import { isInlineChatSessionLinkageActive } from '../../../inline-chat/inline-chat-session-deletion'
import type * as StructuredSessionCreateModule from '../../../runtime/rpc/methods/structured-sessions/creation/structured-agent-session-create'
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
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  afterAll(() => {
    if (bundleRoot) {
      rmSync(bundleRoot, { recursive: true, force: true })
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
})
