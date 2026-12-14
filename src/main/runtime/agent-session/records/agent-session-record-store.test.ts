import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentSessionOwnerProbe } from '../../../../shared/agent-session/lifecycle/leases/agent-session-lease-adjudication'
import type {
  AgentSessionExecutionLocation,
  AgentSessionProcessIdentity,
  AgentSessionRecord
} from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionProviderHandleLink } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import type { AgentSessionRecordStore } from './agent-session-record-store'
import {
  closeTestAgentSessionRecordStores,
  closeTestAgentSessionDatabase,
  openTestAgentSessionDatabase,
  openTestAgentSessionRecordStore,
  reloadTestAgentSessionRecordStore,
  withSeededCleanupHold
} from './agent-session-record-store-test-harness'
import {
  readPersistedTestAgentSessionStore,
  runR4WslAndFolderSuffixHoldMatrix,
  withTestAgentSessionDatabase
} from './agent-session-record-store-persistence.test-fixture'
import type { AgentSessionReserveRequest } from '../ownership/agent-session-reservation-admission'
import {
  claudeProviderHandle,
  codexProviderHandle
} from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'

const NOW = 1_800_000_000_000

const NATIVE: AgentSessionExecutionLocation = {
  executionHostId: 'local',
  wslDistro: null,
  workspaceId: 'workspace-1',
  workspaceKind: 'git-worktree'
}
const WSL: AgentSessionExecutionLocation = { ...NATIVE, wslDistro: 'Ubuntu-22.04' }
const SSH: AgentSessionExecutionLocation = { ...NATIVE, executionHostId: 'ssh:build-box' }
const FOLDER: AgentSessionExecutionLocation = {
  ...NATIVE,
  workspaceId: 'workspace-2',
  workspaceKind: 'folder'
}

const MATCHED: AgentSessionOwnerProbe = { outcome: 'identity-matched', matchedOn: ['spawn-token'] }
const INDETERMINATE: AgentSessionOwnerProbe = { outcome: 'indeterminate', reason: 'no answer' }

let counter = 0

function operationId(now = NOW): string {
  counter += 1
  return `${now}-${String(counter)
    .padStart(32, '0')
    .replaceAll(/[^0-9a-f]/g, '0')}`
}

function reserveRequest(
  overrides: Partial<AgentSessionReserveRequest> = {}
): AgentSessionReserveRequest {
  return {
    sessionId: 'session-alpha',
    location: NATIVE,
    provider: 'claude',
    accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: '/home/dev/.claude-work' },
    expectedFence: null,
    spawnToken: 'spawn-a',
    claimKeyId: 'key-1',
    handoffOperationId: null,
    probe: INDETERMINATE,
    operation: { callerKey: 'client-1', operationId: operationId(), fingerprint: 'fp-1' },
    now: NOW,
    ...overrides
  }
}

function processIdentity(
  overrides: Partial<AgentSessionProcessIdentity> = {}
): AgentSessionProcessIdentity {
  return {
    hostId: 'local',
    pid: 4242,
    processStartTimeMs: 1_700_000_000_000,
    spawnToken: 'spawn-a',
    ...overrides
  }
}

function handleLink(
  overrides: Partial<AgentSessionProviderHandleLink> = {}
): AgentSessionProviderHandleLink {
  return {
    linkId: 'link-1',
    handle: claudeProviderHandle('provider-session-1', 'leaf-1'),
    origin: 'created',
    mintedAtFence: 1,
    observedAt: NOW,
    ...overrides
  }
}

let directory: string

async function open(hostId = 'local'): Promise<AgentSessionRecordStore> {
  return openTestAgentSessionRecordStore(directory, { hostId })
}

async function establishOwner(
  store: AgentSessionRecordStore,
  overrides: Partial<AgentSessionReserveRequest> = {}
): Promise<AgentSessionRecord> {
  const reserved = await store.reserveOwner(reserveRequest(overrides))
  const fence = reserved.record.lease.runtimeFence
  const sessionId = reserved.record.sessionId
  await store.commitProcessIdentity({
    sessionId,
    fence,
    process: processIdentity({ spawnToken: reserved.record.lease.reservedSpawnToken ?? 'spawn-a' }),
    now: NOW
  })
  return store.proveOwner({
    sessionId,
    fence,
    link: handleLink({ mintedAtFence: fence }),
    now: NOW
  })
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'orca-agent-session-store-'))
})

afterEach(async () => {
  await closeTestAgentSessionRecordStores()
  await rm(directory, { recursive: true, force: true })
})

describe('acquisition path', () => {
  it('replays a successful reservation using its saved session when the retry proposes another id', async () => {
    const store = await open()
    const request = reserveRequest()
    await store.reserveOwner(request)
    await store.commitOperationReceipt(
      store.operationOutcomeReceipt({
        callerKey: request.operation.callerKey,
        operationId: request.operation.operationId,
        outcome: { status: 'succeeded', sessionId: 'session-alpha' }
      })
    )
    const replay = await store.reserveOwner({ ...request, sessionId: 'session-beta' })
    expect(replay.disposition).toBe('replayed')
    expect(replay.record.sessionId).toBe('session-alpha')
    expect(store.getRecord('session-beta')).toBeNull()
  })

  it('refuses a child that cannot echo the reserved spawn token', async () => {
    const store = await open()
    await store.reserveOwner(reserveRequest())
    await expect(
      store.commitProcessIdentity({
        sessionId: 'session-alpha',
        fence: 1,
        process: processIdentity({ spawnToken: 'spawn-other' }),
        now: NOW
      })
    ).rejects.toThrow('agent_session_ownership_unknown')
  })

  it('accepts provider proof only for the reserved provider at the current fence', async () => {
    const store = await open()
    await store.reserveOwner(reserveRequest())
    await store.commitProcessIdentity({
      sessionId: 'session-alpha',
      fence: 1,
      process: processIdentity(),
      now: NOW
    })

    await expect(
      store.proveOwner({
        sessionId: 'session-alpha',
        fence: 1,
        link: handleLink({
          handle: codexProviderHandle('thread-1')
        }),
        now: NOW
      })
    ).rejects.toThrow('agent_session_provider_handle_provider_mismatch')
    await expect(
      store.proveOwner({
        sessionId: 'session-alpha',
        fence: 1,
        link: handleLink({ mintedAtFence: 2 }),
        now: NOW
      })
    ).rejects.toThrow('agent_session_provider_handle_stale_fence')
  })

  it.each([
    [
      'provider',
      { provider: 'codex', accountHome: { variable: 'CODEX_HOME', path: '/home/dev/.codex' } }
    ],
    ['account', { accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: '/home/dev/.claude-other' } }]
  ] as const)("refuses to change a session's pinned %s", async (_name, overrides) => {
    const store = await open()
    await establishOwner(store)
    await expect(
      store.reserveOwner(
        reserveRequest({
          ...overrides,
          expectedFence: 1,
          probe: { outcome: 'pid-absent' },
          operation: { callerKey: 'client-1', operationId: operationId(), fingerprint: 'fp-2' }
        })
      )
    ).rejects.toThrow('agent_session_conflict')
  })
})

describe('concurrent claims', () => {
  it('grants exactly one of two concurrent reservations at the next fence', async () => {
    const store = await open()
    await establishOwner(store)
    const request = () =>
      reserveRequest({
        expectedFence: 1,
        probe: { outcome: 'pid-absent' },
        spawnToken: 'spawn-b',
        operation: { callerKey: 'client-1', operationId: operationId(), fingerprint: 'fp-2' }
      })
    const results = await Promise.allSettled([
      store.reserveOwner(request()),
      store.reserveOwner(request())
    ])
    const granted = results.filter((result) => result.status === 'fulfilled')
    expect(granted).toHaveLength(1)
    const refused = results.find((result) => result.status === 'rejected')
    expect((refused as PromiseRejectedResult).reason.message).toBe('agent_session_checkpoint_stale')
    expect(store.getRecord('session-alpha')?.lease.runtimeFence).toBe(2)
  })

  it('refuses the same operation id carrying different parameters', async () => {
    const store = await open()
    const operationId_ = operationId()
    await store.reserveOwner(
      reserveRequest({
        operation: { callerKey: 'client-1', operationId: operationId_, fingerprint: 'fp-1' }
      })
    )
    await expect(
      store.reserveOwner(
        reserveRequest({
          sessionId: 'session-beta',
          operation: { callerKey: 'client-1', operationId: operationId_, fingerprint: 'fp-9' }
        })
      )
    ).rejects.toThrow('agent_session_operation_conflict')
  })

  it('never keeps a change in memory that failed to commit to disk', async () => {
    const store = await open()
    await establishOwner(store)
    const before = store.getRecord('session-alpha')
    const persistedBefore = await readPersistedTestAgentSessionStore(directory)
    // Fail the record update inside commit, like full-disk/I/O failure.
    await withTestAgentSessionDatabase(directory, (db) =>
      db.exec(
        "CREATE TRIGGER fail_record_write BEFORE UPDATE ON agent_session_records BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END"
      )
    )
    await expect(store.setConversationName('session-alpha', 'renamed')).rejects.toThrow(
      'disk I/O error'
    )
    expect(store.getRecord('session-alpha')).toBe(before)
    expect(await readPersistedTestAgentSessionStore(directory)).toEqual(persistedBefore)
  })
})

describe('expiry is not eviction', () => {
  it('never grants a second owner on a lapsed deadline alone', async () => {
    const store = await open()
    const owned = await establishOwner(store)
    const wellPastDeadline = owned.lease.leaseDeadlineAt + 60 * 60 * 1000
    for (const probe of [INDETERMINATE, MATCHED] as const) {
      await expect(
        store.reserveOwner(
          reserveRequest({
            expectedFence: 1,
            probe,
            now: wellPastDeadline,
            operation: {
              callerKey: 'client-1',
              operationId: operationId(wellPastDeadline),
              fingerprint: 'fp-2'
            }
          })
        )
      ).rejects.toThrow(/agent_session_(ownership_unknown|conflict)/)
    }
    expect(store.getRecord('session-alpha')?.lease.runtimeFence).toBe(1)

    const evicted = await store.evictProvenDeadOwner({
      sessionId: 'session-alpha',
      expectedFence: 1,
      probe: { outcome: 'pid-absent' },
      now: wellPastDeadline
    })
    expect(evicted.lease).toMatchObject({ runtimeFence: 2, claimStatus: 'released' })
    expect(evicted.lease.deathEvidence?.kind).toBe('pid-absent')
  })
})

describe('restart reconciliation', () => {
  it('keeps recovery pending across receipts and real writer restarts, without invalidating observers', async () => {
    await establishOwner(await open())
    await closeTestAgentSessionDatabase(directory)
    let store = await open()
    await store.setConversationName('session-alpha', 'retained name')
    expect(
      (await readPersistedTestAgentSessionStore(directory)).records['session-alpha'].lease
    ).toMatchObject({ runtimeFence: 1, unreconciled: true })
    await expect(
      store.renewLease({
        sessionId: 'session-alpha',
        fence: 1,
        childProbe: MATCHED,
        now: NOW + 100
      })
    ).rejects.toThrow('execution_owner_reconciling')

    // A second real installation must retain debt that the first one did not complete.
    await closeTestAgentSessionDatabase(directory)
    store = await open()
    await store.reconcileOnRestart({ probe: async () => MATCHED, now: NOW + 500 })
    await expect(
      store.renewLease({
        sessionId: 'session-alpha',
        fence: 1,
        childProbe: MATCHED,
        now: NOW + 600
      })
    ).resolves.toMatchObject({ lease: { runtimeFence: 1, ownerProcess: { pid: 4242 } } })
    const database = await openTestAgentSessionDatabase(directory)
    expect((await database.loadRecords()).records.get('session-alpha')?.lease.unreconciled).toBe(
      false
    )
    expect(
      (await readPersistedTestAgentSessionStore(directory)).records['session-alpha'].lease
    ).toMatchObject({ runtimeFence: 1, unreconciled: false, ownerProcess: { pid: 4242 } })

    await closeTestAgentSessionDatabase(directory)
    store = await open()
    await expect(
      store.renewLease({
        sessionId: 'session-alpha',
        fence: 1,
        childProbe: MATCHED,
        now: NOW + 700
      })
    ).rejects.toThrow('execution_owner_reconciling')
  })

  it('rejects a held restart verdict after an ordinary record change', async () => {
    await establishOwner(await open())
    const store = await open()
    const probe = Promise.withResolvers<AgentSessionOwnerProbe>()
    const started = Promise.withResolvers<void>()
    const stale = store.reconcileOnRestart({
      probe: async () => {
        started.resolve()
        return probe.promise
      },
      now: NOW + 1_000
    })
    await started.promise
    await store.setConversationName('session-alpha', 'new name')
    probe.resolve({ outcome: 'pid-absent' })
    expect(await stale).toEqual(new Map())
    expect(
      (await readPersistedTestAgentSessionStore(directory)).records['session-alpha']
    ).toMatchObject({
      conversationName: 'new name',
      lease: {
        runtimeFence: 1,
        claimStatus: 'live',
        unreconciled: true,
        ownerProcess: { pid: 4242, spawnToken: 'spawn-a' }
      }
    })
    await store.reconcileOnRestart({ probe: async () => MATCHED, now: NOW + 1_100 })
    await expect(
      store.renewLease({
        sessionId: 'session-alpha',
        fence: 1,
        childProbe: MATCHED,
        now: NOW + 1_200
      })
    ).resolves.toMatchObject({ lease: { runtimeFence: 1 } })
  })

  it('never applies a stale restart probe to a lease another reconcile already settled', async () => {
    await establishOwner(await open())
    const store = await open()
    let releaseProbe!: (probe: AgentSessionOwnerProbe) => void
    let markProbeStarted!: () => void
    const probeStarted = new Promise<void>((resolve) => (markProbeStarted = resolve))
    const probeResult = new Promise<AgentSessionOwnerProbe>((resolve) => (releaseProbe = resolve))
    const stale = store.reconcileOnRestart({
      probe: async () => {
        markProbeStarted()
        return probeResult
      },
      now: NOW + 1_000
    })

    await probeStarted
    const settled = await store.reconcileOnRestart({ probe: async () => MATCHED, now: NOW + 500 })
    expect(settled.get('session-alpha')?.lease).toMatchObject({ claimStatus: 'live' })

    releaseProbe({ outcome: 'pid-absent' })
    expect(await stale).toEqual(new Map())
    const persisted = await readPersistedTestAgentSessionStore(directory)
    expect(persisted.records['session-alpha'].lease).toMatchObject({
      runtimeFence: 1,
      claimStatus: 'live',
      ownerProcess: { pid: 4242, spawnToken: 'spawn-a' },
      unreconciled: false
    })
  })
})

describe('host and workspace isolation', () => {
  it.each([
    ['WSL', WSL],
    ['SSH', SSH],
    ['another workspace', FOLDER],
    ['another workspace kind', { ...NATIVE, workspaceKind: 'folder' }]
  ] as const)('refuses to move one session id to %s', async (_name, location) => {
    const store = await open()
    await establishOwner(store)
    await expect(
      store.reserveOwner(
        reserveRequest({
          location,
          expectedFence: 1,
          probe: { outcome: 'pid-absent' },
          operation: { callerKey: 'client-1', operationId: operationId(), fingerprint: 'fp-2' }
        })
      )
    ).rejects.toThrow('agent_session_conflict')
  })
})

describe('chat delete', () => {
  it("never reuses a deleted chat's id, even after the store reopens", async () => {
    const store = await open()
    const owned = await establishOwner(store)
    await store.evictProvenDeadOwner({
      sessionId: 'session-alpha',
      expectedFence: 1,
      probe: { outcome: 'pid-absent' },
      now: owned.lease.leaseDeadlineAt + 60 * 60 * 1000
    })

    expect(
      await store.forgetChat({
        chatId: 'session-alpha',
        sessionIds: ['session-alpha'],
        conversations: []
      })
    ).toBe(true)
    expect(store.getRecord('session-alpha')).toBeNull()
    await closeTestAgentSessionDatabase(directory)
    const reopened = await open()

    await expect(reopened.reserveOwner(reserveRequest())).rejects.toThrow('agent_session_deleted')
    expect(reopened.getRecord('session-alpha')).toBeNull()
  })
})

describe('inline-chat purpose and background founding', () => {
  it('founds and reserves inline-chat sessions in background without a tab and survives SQLite reload', async () => {
    const store = await open()
    const founded = await store.founding.commit(
      reserveRequest({
        sessionId: 'inline-founded-1',
        purpose: 'inline-chat',
        operation: { callerKey: 'client-1', operationId: operationId(), fingerprint: 'fp-inline-1' }
      })
    )
    const reserved = await store.reserveOwner(
      reserveRequest({
        sessionId: 'inline-reserved-1',
        purpose: 'inline-chat',
        operation: { callerKey: 'client-1', operationId: operationId(), fingerprint: 'fp-inline-2' }
      })
    )
    await store.founding.commit(
      reserveRequest({
        sessionId: 'regular-closed-1',
        operation: { callerKey: 'client-1', operationId: operationId(), fingerprint: 'fp-reg-1' }
      })
    )
    await store.setSessionTabVisibility('regular-closed-1', false)
    // Settle background backfill so isSessionExplicitlyClosed enforces its real invariant.
    await store.backfillBackgroundSessions(() => false)

    expect(founded.record.purpose).toBe('inline-chat')
    expect(reserved.record.purpose).toBe('inline-chat')
    for (const id of ['inline-founded-1', 'inline-reserved-1']) {
      expect(store.isSessionInBackground(id)).toBe(true)
      expect(store.isSessionExplicitlyClosed(id)).toBe(false)
      expect(store.isSessionTabVisible(id)).toBe(false)
      expect(store.getSessionTabId(id)).toBeNull()
    }
    expect(store.isSessionExplicitlyClosed('regular-closed-1')).toBe(true)
    expect(store.listBackgroundSessionIds().toSorted()).toEqual([
      'inline-founded-1',
      'inline-reserved-1'
    ])

    const persisted = await readPersistedTestAgentSessionStore(directory)
    expect(persisted.records['inline-founded-1'].purpose).toBe('inline-chat')
    expect(persisted.records['inline-reserved-1'].purpose).toBe('inline-chat')
    expect(persisted.backgroundSessionIds?.toSorted()).toEqual([
      'inline-founded-1',
      'inline-reserved-1'
    ])
    expect(persisted.sessionTabs).toEqual([])

    const reloaded = await reloadTestAgentSessionRecordStore(directory)
    for (const id of ['inline-founded-1', 'inline-reserved-1']) {
      expect(reloaded.getRecord(id)?.purpose).toBe('inline-chat')
      expect(reloaded.getConversation(id)?.purpose).toBe('inline-chat')
      expect(reloaded.isSessionInBackground(id)).toBe(true)
      expect(reloaded.isSessionExplicitlyClosed(id)).toBe(false)
      expect(reloaded.isSessionTabVisible(id)).toBe(false)
      expect(reloaded.getSessionTabId(id)).toBeNull()
    }
    expect(reloaded.isSessionExplicitlyClosed('regular-closed-1')).toBe(true)
    expect(reloaded.listBackgroundSessionIds().toSorted()).toEqual([
      'inline-founded-1',
      'inline-reserved-1'
    ])
  })

  it('P1-7 & P2-8: holds untrustworthy open locations unscoped while releasing explicitly closed non-writable records with views', async () => {
    for (const badHost of [
      'not-a-host',
      'LOCAL',
      'runtime:unresolved-owner',
      'runtime:unresolved%2Downer',
      'ssh:%20',
      'runtime:%20',
      'ssh:server%20',
      'runtime:%00'
    ]) {
      await withSeededCleanupHold(
        {
          name: badHost.replace(/[^a-z0-9]/gi, '_'),
          openInTab: true,
          mutate: (rec) => ({
            ...rec,
            location: Object.assign({}, rec.location, { executionHostId: badHost })
          })
        },
        async (h) => {
          expect(h.store.getRecord(h.sessionId)).not.toBeNull()
          expect(await h.checkAll()).toEqual({
            outcomes: ['unverified', 'unverified', 'unverified'],
            other: 'unverified'
          })
        }
      )
    }

    await withSeededCleanupHold(
      {
        name: 'blank-ws',
        openInTab: true,
        mutate: (rec) => ({
          ...rec,
          providerHandleChain: 'broken',
          location: Object.assign({}, rec.location, { workspaceId: ' ' })
        })
      },
      async (blankWs) => {
        expect(await blankWs.checkAll()).toEqual({
          outcomes: ['unverified', 'unverified', 'unverified'],
          other: 'unverified'
        })
      }
    )

    for (const [index, paddedWorkspaceId] of [
      ' repo::C:/Repo/X',
      'repo:: C:/Repo/X',
      'repo::C:/Repo/X ',
      'repo ::C:/Repo/X'
    ].entries()) {
      await withSeededCleanupHold(
        {
          name: `padded-ws-${index}`,
          openInTab: true,
          mutate: (rec) => ({
            ...rec,
            location: Object.assign({}, rec.location, { workspaceId: paddedWorkspaceId })
          })
        },
        async (padded) => {
          expect(padded.store.getRecord(padded.sessionId)).not.toBeNull()
          expect(await padded.checkAll()).toEqual({
            outcomes: ['unverified', 'unverified', 'unverified'],
            other: 'unverified'
          })
        }
      )
    }

    for (const [index, validRemoteHost] of [
      'ssh:server',
      'runtime:wsl:x',
      'runtime:wsl%3Ax'
    ].entries()) {
      await withSeededCleanupHold(
        {
          name: `remote-control-${index}`,
          openInTab: true,
          mutate: (rec) => ({
            ...rec,
            location: Object.assign({}, rec.location, { executionHostId: validRemoteHost })
          })
        },
        async (remoteControl) => {
          expect(await remoteControl.checkAll()).toEqual({
            outcomes: ['none', 'none', 'none'],
            other: 'none'
          })
        }
      )
    }

    await withSeededCleanupHold(
      {
        name: 'non-writable-view',
        openInTab: true,
        backfilled: true,
        mutate: (rec) => ({
          ...rec,
          lease: Object.assign({}, rec.lease, { minimumNextFence: -1 })
        })
      },
      async (nonWritable) => {
        expect(await nonWritable.checkAll()).toEqual({
          outcomes: ['unverified', 'unverified', 'unverified'],
          other: 'none'
        })
        await nonWritable.store.setSessionTabVisibility(nonWritable.sessionId, false)
        expect(nonWritable.store.isSessionExplicitlyClosed(nonWritable.sessionId)).toBe(true)
        expect(await nonWritable.checkAll()).toEqual({
          outcomes: ['none', 'none', 'none'],
          other: 'none'
        })
      }
    )

    await withSeededCleanupHold(
      {
        name: 'non-writable-unbackfilled',
        openInTab: false,
        backfilled: false,
        mutate: (rec) => ({
          ...rec,
          lease: Object.assign({}, rec.lease, { minimumNextFence: -1 })
        })
      },
      async (unbackfilled) => {
        expect(await unbackfilled.checkAll()).toEqual({
          outcomes: ['unverified', 'unverified', 'unverified'],
          other: 'none'
        })
      }
    )
  })

  it('P2-1: fails closed on malformed folder-workspace suffixes and ASCII control/NUL chars in workspaceId or wslDistro', async () => {
    const folderUuid = '12345678-1234-1234-1234-1234567890ab'
    const folderVariants = [
      { worktreeId: `repo::C:/Repo/X::workspace:${folderUuid}`, path: 'C:/Repo/X' },
      { worktreeId: `repo::C:\\Repo\\X::workspace:${folderUuid}`, path: 'C:\\Repo\\X' },
      { worktreeId: `repo::c:\\repo\\x::workspace:${folderUuid}`, path: 'c:\\repo\\x' }
    ]
    const wslVariants = [
      {
        worktreeId: 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo',
        path: '\\\\wsl$\\Ubuntu\\home\\user\\repo'
      },
      {
        worktreeId: 'repo::\\\\wsl.localhost\\Ubuntu\\home\\user\\repo',
        path: '\\\\wsl.localhost\\Ubuntu\\home\\user\\repo'
      }
    ]
    const badFolderIds = [
      `repo::C:/Repo/X ::workspace:${folderUuid}`,
      `repo::C:/Repo/X\t::workspace:${folderUuid}`,
      `repo::::workspace:${folderUuid}`,
      'repo::C:/Repo/X::workspace:',
      'repo::C:/Repo/X::workspace: ',
      `repo::C:/Repo/X\0::workspace:${folderUuid}`
    ]
    const badControlIds = [
      'repo::C:/Repo/X\0',
      'repo\0::C:/Repo/X',
      'repo::C:/Repo/X\x07',
      'repo::C:/Repo/X\x7f',
      'folder-ws\0'
    ]
    const badDistros = ['Ubuntu\0', 'Ubuntu\x1f']

    for (const unreadable of [false, true]) {
      const rawPatch = unreadable ? { providerHandleChain: 'broken' } : {}
      for (const [index, workspaceId] of badFolderIds.entries()) {
        await withSeededCleanupHold(
          {
            name: `bad-folder-${unreadable ? 'u' : 'r'}-${index}`,
            openInTab: true,
            variants: folderVariants,
            mutate: (rec) => ({
              ...rec,
              ...rawPatch,
              location: Object.assign({}, rec.location, { workspaceId, workspaceKind: 'folder' })
            })
          },
          async (h) => {
            expect(h.store.getRecord(h.sessionId) === null).toBe(unreadable)
            expect(await h.checkAll()).toEqual({
              outcomes: ['unverified', 'unverified', 'unverified'],
              other: 'unverified'
            })
          }
        )
      }
      for (const [index, workspaceId] of badControlIds.entries()) {
        await withSeededCleanupHold(
          {
            name: `bad-ctrl-${unreadable ? 'u' : 'r'}-${index}`,
            openInTab: true,
            mutate: (rec) => ({
              ...rec,
              ...rawPatch,
              location: Object.assign({}, rec.location, { workspaceId })
            })
          },
          async (h) => {
            expect(h.store.getRecord(h.sessionId) === null).toBe(unreadable)
            expect(await h.checkAll()).toEqual({
              outcomes: ['unverified', 'unverified', 'unverified'],
              other: 'unverified'
            })
          }
        )
      }
      for (const [index, wslDistro] of badDistros.entries()) {
        await withSeededCleanupHold(
          {
            name: `bad-distro-${unreadable ? 'u' : 'r'}-${index}`,
            openInTab: true,
            variants: wslVariants,
            mutate: (rec) => ({
              ...rec,
              ...rawPatch,
              location: Object.assign({}, rec.location, {
                workspaceId: 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo',
                wslDistro
              })
            })
          },
          async (h) => {
            expect(h.store.getRecord(h.sessionId) === null).toBe(unreadable)
            expect(await h.checkAll()).toEqual({
              outcomes: ['unverified', 'unverified'],
              other: 'unverified'
            })
          }
        )
      }
      await withSeededCleanupHold(
        {
          name: `valid-folder-${unreadable ? 'u' : 'r'}`,
          openInTab: true,
          variants: folderVariants,
          mutate: (rec) => ({
            ...rec,
            ...rawPatch,
            location: Object.assign({}, rec.location, {
              workspaceId: `repo::C:/Repo/X::workspace:${folderUuid}`,
              workspaceKind: 'folder'
            })
          })
        },
        async (h) => {
          expect(h.store.getRecord(h.sessionId) === null).toBe(unreadable)
          expect(await h.checkAll()).toEqual({
            outcomes: unreadable
              ? ['unverified', 'unverified', 'unverified']
              : ['waiting', 'waiting', 'waiting'],
            other: 'none'
          })
        }
      )
      await withSeededCleanupHold(
        {
          name: `valid-wsl-${unreadable ? 'u' : 'r'}`,
          openInTab: true,
          variants: wslVariants,
          mutate: (rec) => ({
            ...rec,
            ...rawPatch,
            location: Object.assign({}, rec.location, {
              workspaceId: 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo',
              wslDistro: 'Ubuntu'
            })
          })
        },
        async (h) => {
          expect(h.store.getRecord(h.sessionId) === null).toBe(unreadable)
          expect(await h.checkAll()).toEqual({
            outcomes: unreadable ? ['unverified', 'unverified'] : ['waiting', 'waiting'],
            other: 'none'
          })
        }
      )
    }
  })

  it('Stage 2 R4 P1-4 & P2-6: rejects separator/dot WSL distros and unrecognized folder suffixes across healthy, broken-chain, and bad-fence records', async () => {
    const res = await runR4WslAndFolderSuffixHoldMatrix(withSeededCleanupHold)
    const fourUnverified = ['unverified', 'unverified', 'unverified', 'unverified']
    expect(res.badDistroResults).toEqual(Array.from({ length: 12 }, () => fourUnverified))
    expect(res.badFolderResults).toEqual(Array.from({ length: 6 }, () => fourUnverified))
    expect(res.validDistroScoped).toEqual(['waiting', 'waiting', 'waiting', 'none', 'none'])
    expect(res.validFolderSibling).toEqual(['waiting', 'waiting', 'waiting', 'none', 'none'])
  })
})
