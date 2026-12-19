import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentSessionOwnerProbe } from '../../../../shared/agent-session/lifecycle/leases/agent-session-lease-adjudication'
import type { AgentSessionExecutionLocation } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionRecordStore } from './agent-session-record-store'
import {
  closeTestAgentSessionRecordStores,
  openTestAgentSessionRecordStore,
  reloadTestAgentSessionRecordStore,
  withSeededCleanupHold
} from './agent-session-record-store-test-harness'
import {
  readPersistedTestAgentSessionStore,
  runR4WslAndFolderSuffixHoldMatrix
} from './agent-session-record-store-persistence.test-fixture'
import type { AgentSessionReserveRequest } from '../ownership/agent-session-reservation-admission'

const NOW = 1_800_000_000_000

const NATIVE: AgentSessionExecutionLocation = {
  executionHostId: 'local',
  wslDistro: null,
  workspaceId: 'workspace-1',
  workspaceKind: 'git-worktree'
}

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

let directory: string

async function open(hostId = 'local'): Promise<AgentSessionRecordStore> {
  return openTestAgentSessionRecordStore(directory, { hostId })
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'orca-agent-session-store-inline-'))
})

afterEach(async () => {
  await closeTestAgentSessionRecordStores()
  await rm(directory, { recursive: true, force: true })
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
