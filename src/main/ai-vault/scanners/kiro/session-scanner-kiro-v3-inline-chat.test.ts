import { rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeAgentSessionRecord } from '../../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import {
  searchHit,
  searchResults
} from '../../../../shared/ai-vault/search/ai-vault-search-test-fixture'
import { withR14TabStore } from '../../../inline-chat/inline-chat-git-rename-tracker.test-fixture'
import { R14_TAB_CHATS } from '../../../inline-chat/inline-chat-trunk-keep-alive.test-fixture'
import { makeTabReserveRequest } from '../../../inline-chat/inline-chat-turn-context.test-fixture'
import { disposeSharedInlineChatDbWorkerClient } from '../../../inline-chat/db-worker/inline-chat-db-worker-client'
import {
  buildInlineChatDbWorkerBundle,
  makeLocalFolderInlineChatRuntime,
  resetBundledSharedInlineChatWorker,
  spawnBundledInlineChatDbWorkerClient
} from '../../../inline-chat/db-worker/inline-chat-db-worker.test-fixture'
import { openInlineChatDatabase } from '../../../inline-chat/inline-chat-database'
import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError
} from '../../../inline-chat/inline-chat-database-types'
import { InlineChatService } from '../../../inline-chat/inline-chat-service'
import type { StructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { openRawJournalDomainStore } from '../../../runtime/agent-session/records/agent-session-record-store-test-harness'
import type { OrcaRuntimeService } from '../../../runtime/orca-runtime'
import Database from '../../../sqlite/sync-database'
import {
  makeEncodedCodexInlineOwner,
  seedDomainDb
} from '../../../inline-chat/inline-chat-lifecycle-maintenance.test-fixture'
import {
  readInlineChatProviderHandleIndex,
  resetInlineChatProviderHandleIndexForTests
} from '../../../inline-chat/inline-chat-provider-handle-index'
import { journalDomainDatabasePath } from '../../../native-chat/agent-session-journal/database/journal-host-database'
import { setStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { getProfileUserDataPath } from '../../../orca-profiles/profile-storage-paths'
import { openPreallocatedWalDomainDb } from '../../scanner-fixtures/session-scanner-test-fixtures'
import {
  finalizeUnprojectedSearchResponse,
  OPENS_EVERY_STRUCTURED_CHAT,
  projectStructuredAiVaultSessions
} from '../../structured-sessions/structured-session-ownership'
import {
  historySession,
  listResult
} from '../../structured-sessions/structured-session-ownership.test-support'

afterEach(() => {
  setStructuredAgentSessionHost(null)
})

describe('Inline chat WAL revalidation, explicit delete checks, and clean tab writes', () => {
  it('Stage 2 R5 P2-5: revalidates warm index snapshotStamp for hostless list/search across equal-mtime preallocated WAL commit and truncated 32-byte -shm', async () => {
    const domainDbPath = journalDomainDatabasePath(getProfileUserDataPath())
    const ownedId = '019fd532-7c11-7a90-b6de-4e1a2c3d9999'
    const remId = '019fd532-7c11-7a90-b6de-4e1a2c3d9502'
    const { bundleRoot, workerBundlePath } = await buildInlineChatDbWorkerBundle('orca-r5-p2-5-')
    const clearDomainFiles = () => {
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        rmSync(`${domainDbPath}${suffix}`, { force: true })
      }
    }
    const probe = async () => {
      const listed = await projectStructuredAiVaultSessions(
        {
          ...listResult(),
          sessions: [
            historySession({ id: `local:codex:${ownedId}`, sessionId: ownedId }),
            historySession({
              id: `remote:${remId}`,
              executionHostId: 'runtime:remote',
              sessionId: remId
            })
          ]
        },
        OPENS_EVERY_STRUCTURED_CHAT
      )
      const searched = await finalizeUnprojectedSearchResponse({
        ...searchResults(),
        hits: [
          { ...searchHit(), executionHostId: 'local' as const, sessionId: ownedId },
          { ...searchHit(), executionHostId: 'runtime:remote' as const, sessionId: remId }
        ]
      })
      return [
        listed.sessions.map((s) => s.sessionId),
        searched.kind === 'results' ? searched.hits.map((h) => h.sessionId) : []
      ]
    }
    try {
      setStructuredAgentSessionHost(null)
      clearDomainFiles()
      resetBundledSharedInlineChatWorker(workerBundlePath)
      const walDb = openPreallocatedWalDomainDb(domainDbPath)
      const pinned = new Date('2026-08-12T00:00:00.000Z')
      try {
        utimesSync(`${domainDbPath}-wal`, pinned, pinned)
        const walBefore = statSync(`${domainDbPath}-wal`, { bigint: true })
        // Warm cache while empty: both hostless list and search see local + remote.
        expect(await probe()).toEqual([
          [ownedId, remId],
          [ownedId, remId]
        ])
        // Commit valid inline Codex owner with equal WAL mtime and NO invalidation notification.
        const encoded = makeEncodedCodexInlineOwner('inline-r5-p2-5')
        walDb
          .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
          .run('inline-r5-p2-5', JSON.stringify(encoded))
        utimesSync(`${domainDbPath}-wal`, pinned, pinned)
        const walAfter = statSync(`${domainDbPath}-wal`, { bigint: true })
        expect([walAfter.size, walAfter.mtimeNs]).toEqual([walBefore.size, walBefore.mtimeNs])
        // Warm cache revalidates snapshotStamp, re-reads fresh owner, and hides owned local row/hit.
        expect(await probe()).toEqual([[remId], [remId]])
      } finally {
        walDb.close()
      }
      // Control 2: warm DELETE-mode empty DB, then add truncated 32-byte -shm (no clock manipulation).
      clearDomainFiles()
      resetBundledSharedInlineChatWorker(workerBundlePath)
      seedDomainDb(domainDbPath, [])
      expect(await probe()).toEqual([
        [ownedId, remId],
        [ownedId, remId]
      ])
      writeFileSync(`${domainDbPath}-shm`, Buffer.alloc(32, 1))
      expect((await readInlineChatProviderHandleIndex(domainDbPath)).readable).toBe(false)
      expect(await probe()).toEqual([[remId], [remId]])
    } finally {
      setStructuredAgentSessionHost(null)
      await disposeSharedInlineChatDbWorkerClient()
      clearDomainFiles()
      resetInlineChatProviderHandleIndexForTests()
      rmSync(bundleRoot, { recursive: true, force: true })
    }
  })

  it('Stage 2 R6 P1-3: explicit deleteThread and deleteAnchor recheck live writable watermark, write-floor, and exact thread mapping inside host.serialize before forgetting', async () => {
    const { bundleRoot, workerBundlePath } = await buildInlineChatDbWorkerBundle('orca-r6-p1-3-w-')
    const [sessionA, sessionB] = [
      '99999999-9999-4999-8999-999999999991',
      '99999999-9999-4999-8999-999999999992'
    ]
    const makeInlineJson = (sessionId: string) => {
      const lease = agentSessionLeaseFixture({ sessionId })
      const base = agentSessionRecordFixture(lease)
      return JSON.stringify(
        encodeAgentSessionRecord({
          ...base,
          sessionId,
          purpose: 'inline-chat',
          createdAt: 20_000,
          updatedAt: 20_000,
          lease: { ...lease, claimStatus: 'released', ownerProcess: null, unreconciled: false }
        })
      )
    }
    const anchorInput = {
      repoCommonDirKey: 'repo-r6-p1-3',
      remoteKeys: [],
      anchorKind: 'folder' as const,
      anchorFilePath: 'src/p13.ts',
      startLine: 1,
      startCol: 1,
      endLine: 1,
      endCol: 5,
      selectedRawText: 'const',
      selectedLinesSha256: 'hash-p13'
    }
    type Scenario = 'bom' | 'marker-99000' | 'read-only' | 'rebind-b' | 'unchanged'
    const scenarios: readonly Scenario[] = [
      'bom',
      'marker-99000',
      'read-only',
      'rebind-b',
      'unchanged'
    ]
    try {
      for (const op of ['deleteThread', 'deleteAnchor'] as const) {
        for (const scenario of scenarios) {
          const harness = openRawJournalDomainStore(
            [
              [sessionA, makeInlineJson(sessionA)],
              [sessionB, makeInlineJson(sessionB)]
            ],
            `orca-r6-p1-3-${op}-${scenario}-`
          )
          const { root, store } = harness
          const dbPath = join(root, 'inline-chats.db')
          const seeded = openInlineChatDatabase(dbPath, { now: () => 10_000 })
          const created = seeded.createAnchorAndThread(anchorInput, {
            sessionId: sessionA,
            forkKind: 'root',
            originWorkspaceId: 'ws-1',
            originWorktreeIdentityKey: 'wt2:local:ws-1',
            title: 'warm'
          })
          seeded.close()
          const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
          let injected = false
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: real-store host adapter exercising deleteOrcaChat serialization lane.
          const host = {
            deps: { store, adapter: {}, journalDatabase: { stateDirectory: root } },
            hasSession: () => false,
            isSessionTabVisible: () => false,
            subscribeStatus: () => () => {},
            subscribeTurnCompletions: () => () => {},
            mutations: { removeStatus: vi.fn() },
            serialize: async (id: string, work: () => Promise<unknown>) => {
              if (!injected && id === sessionA && scenario !== 'unchanged') {
                injected = true
                const ext = new Database(dbPath)
                try {
                  if (scenario === 'bom') {
                    ext
                      .prepare("UPDATE schema_meta SET value = ? WHERE key = 'db_created_at'")
                      .run('\uFEFF10000')
                  } else if (scenario === 'marker-99000') {
                    ext
                      .prepare("UPDATE schema_meta SET value = 99000 WHERE key = 'db_created_at'")
                      .run()
                  } else if (scenario === 'read-only') {
                    ext.exec('PRAGMA user_version = 100')
                    ext
                      .prepare("UPDATE schema_meta SET value = '100' WHERE key = 'write_floor'")
                      .run()
                  } else {
                    ext
                      .prepare('UPDATE inline_chat_threads SET session_id = ? WHERE id = ?')
                      .run(sessionB, created.thread.id)
                  }
                } finally {
                  ext.close()
                }
              }
              return work()
            }
          } as unknown as StructuredAgentSessionHost
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: runtime adapter with real deleteOrcaChat fields.
          const runtime = {
            ...makeLocalFolderInlineChatRuntime(root),
            ensureStructuredAgentSessionHost: async () => {},
            bots: { list: () => [] },
            getOrchestrationDb: () => {
              throw new Error('no orchestration db')
            }
          } as unknown as OrcaRuntimeService
          const service = new InlineChatService({
            runtime,
            dbPath,
            domainDbPath: null,
            dbWorkerClient: client,
            getHost: () => host,
            now: () => 10_000,
            logger: { warn: () => {} }
          })
          try {
            setStructuredAgentSessionHost(host)
            await service.renameThread({ threadId: created.thread.id, title: 'warmed' })
            const runDelete = () =>
              op === 'deleteThread'
                ? service.deleteThread({ threadId: created.thread.id })
                : service.deleteAnchor({ anchorId: created.anchor.id })
            if (scenario === 'bom' || scenario === 'marker-99000') {
              await expect(runDelete()).rejects.toBeInstanceOf(InlineChatDatabaseReplacedError)
            } else if (scenario === 'read-only') {
              await expect(runDelete()).rejects.toBeInstanceOf(InlineChatDatabaseReadOnlyError)
            } else if (scenario === 'rebind-b') {
              expect(await runDelete()).toEqual({ outcome: 'refused', reason: 'unavailable' })
            } else {
              expect(await runDelete()).toEqual({
                outcome: 'deleted',
                deletedAnchorId: created.anchor.id
              })
            }
            const sqlCount = harness.countSql()
            const verify = new Database(dbPath, { readonly: true, fileMustExist: true })
            try {
              const row = verify
                .prepare('SELECT session_id FROM inline_chat_threads WHERE id = ?')
                .get(created.thread.id)
              if (scenario === 'unchanged') {
                expect([sqlCount, store.getRecord(sessionA), row]).toEqual([1, null, undefined])
                expect(store.getRecord(sessionB)).not.toBeNull()
              } else {
                expect([injected, sqlCount, row?.session_id]).toEqual([
                  true,
                  2,
                  scenario === 'rebind-b' ? sessionB : sessionA
                ])
                expect(store.getRecord(sessionA)).not.toBeNull()
                expect(store.getRecord(sessionB)).not.toBeNull()
              }
            } finally {
              verify.close()
            }
          } finally {
            setStructuredAgentSessionHost(null)
            await service.dispose()
            client.dispose()
            await client.retired()
            harness.close()
          }
        }
      }
    } finally {
      rmSync(bundleRoot, { recursive: true, force: true })
    }
  })

  it('Stage 1 R14 P1-1e: clean store allows non-colliding tab writes, reserveOwner, and founding.commit', async () => {
    const { c, e, f } = R14_TAB_CHATS
    await withR14TabStore(undefined, async ({ store }) => {
      await store.setSessionTabVisibility(c, true, 'tab-c')
      const r = await store.reserveOwner(makeTabReserveRequest(e, 'ok-r', 'tab-e'))
      const d = await store.founding.commit(makeTabReserveRequest(f, 'ok-f', 'tab-f'))
      expect([
        r.disposition,
        d.disposition,
        store.getSessionTabId(c),
        store.getSessionTabId(f)
      ]).toEqual(['created', 'created', 'tab-c', 'tab-f'])
    })
  })
})
