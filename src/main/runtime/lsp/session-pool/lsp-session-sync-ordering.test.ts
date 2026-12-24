import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseLspDocumentStamp } from '../../../../shared/lsp/lsp-document-stamp'
import type {
  LspServerPushEvent,
  LspSyncDocumentParams
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import { LspSessionDocumentTracker } from './lsp-session-document-tracker'
import { LspSessionSupervisor } from './lsp-session-supervisor'
import { createInMemoryLspHarness, TS_DESCRIPTOR } from './lsp-session-test-harness'

async function yieldMicrotaskTurns(turns: number): Promise<void> {
  for (let idx = 0; idx < turns; idx += 1) {
    await Promise.resolve()
  }
}

describe('LspSessionSupervisor FIFO sync ordering & authoritative client versions', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('serializes concurrent syncDocument calls FIFO under jittered probeFs latencies', async () => {
    vi.useFakeTimers()
    const harness = createInMemoryLspHarness()
    let syncInvocation = 0
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: {
        exists: async (candidate) => {
          if (candidate.endsWith('tsconfig.json') && candidate.includes('/src/')) {
            syncInvocation += 1
            const turns = syncInvocation === 1 ? 16 : syncInvocation === 2 ? 10 : 1
            await yieldMicrotaskTurns(turns)
          }
          return false
        },
        readDirNames: async () => []
      },
      restartBaseDelayMs: 50
    })

    const docUri = 'file:///workspace/fifo/src/app.ts'
    const baseScope = {
      executionHostId: 'local',
      worktree: '/workspace/fifo',
      filePath: '/workspace/fifo/src/app.ts',
      documentUri: docUri,
      languageId: 'typescript'
    }

    const pOpen = supervisor.syncDocument({
      ...baseScope,
      syncKind: 'open',
      version: 1,
      text: 'abc'
    })
    const pV2 = supervisor.syncDocument({
      ...baseScope,
      syncKind: 'change',
      version: 2,
      contentChanges: [
        { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } }, text: 'X' }
      ]
    })
    const pV3 = supervisor.syncDocument({
      ...baseScope,
      syncKind: 'change',
      version: 3,
      contentChanges: [
        { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 4 } }, text: 'Y' }
      ]
    })

    await Promise.all([pOpen, pV2, pV3])

    const server = harness.instances[0]
    const changeVersions = server.receivedNotifications
      .filter((n) => n.method === 'textDocument/didChange')
      .map((n) => {
        const td = isPlainObjectRecord(n.params) ? n.params.textDocument : null
        return isPlainObjectRecord(td) ? td.version : null
      })
    expect(changeVersions).toEqual([2, 3])

    server.crash(1, 'boom')
    await vi.advanceTimersByTimeAsync(50)
    const replayed = harness.instances[1].receivedNotifications.find(
      (n) => n.method === 'textDocument/didOpen'
    )
    expect(replayed?.params).toEqual({
      textDocument: { uri: docUri, languageId: 'typescript', version: 3, text: 'abcXY' }
    })

    await supervisor.dispose()
  })

  it('keeps client version strictly authoritative across reconnect re-open and duplicate changes', async () => {
    vi.useFakeTimers()
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] },
      restartBaseDelayMs: 50
    })

    // Scenario F: open(v1, "abc") -> reconnect open(v1, "abc") -> incremental v2(+X), v3(+Y), v4(+Z).
    const uriF = 'file:///workspace/ver/f.ts'
    const scopeF = {
      executionHostId: 'local',
      worktree: '/workspace/ver',
      filePath: '/workspace/ver/f.ts',
      documentUri: uriF,
      languageId: 'typescript'
    }
    await supervisor.syncDocument({ ...scopeF, syncKind: 'open', version: 1, text: 'abc' })
    await supervisor.syncDocument({ ...scopeF, syncKind: 'open', version: 1, text: 'abc' })
    await supervisor.syncDocument({
      ...scopeF,
      syncKind: 'change',
      version: 2,
      contentChanges: [
        { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } }, text: 'X' }
      ]
    })
    await supervisor.syncDocument({
      ...scopeF,
      syncKind: 'change',
      version: 3,
      contentChanges: [
        { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 4 } }, text: 'Y' }
      ]
    })
    await supervisor.syncDocument({
      ...scopeF,
      syncKind: 'change',
      version: 4,
      contentChanges: [
        { range: { start: { line: 0, character: 5 }, end: { line: 0, character: 5 } }, text: 'Z' }
      ]
    })

    // Verify reconnect open(v1) sent didClose + didOpen(v1) rather than inflating version.
    const fMethods = harness.instances[0].receivedNotifications.map((n) => n.method)
    expect(fMethods.slice(0, 7)).toEqual([
      'initialized',
      'workspace/didChangeConfiguration',
      'textDocument/didOpen',
      'textDocument/didClose',
      'textDocument/didOpen',
      'textDocument/didChange',
      'textDocument/didChange'
    ])

    // Scenario G: open(v1, "abc") -> change(v2, +X) -> duplicate change(v2, +X) -> change(v3, +Y).
    const uriG = 'file:///workspace/ver/g.ts'
    const scopeG = {
      executionHostId: 'local',
      worktree: '/workspace/ver',
      filePath: '/workspace/ver/g.ts',
      documentUri: uriG,
      languageId: 'typescript'
    }
    await supervisor.syncDocument({ ...scopeG, syncKind: 'open', version: 1, text: 'abc' })
    const editV2: LspSyncDocumentParams & { executionHostId: string } = {
      ...scopeG,
      syncKind: 'change',
      version: 2,
      contentChanges: [
        { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } }, text: 'X' }
      ]
    }
    await supervisor.syncDocument(editV2)
    await supervisor.syncDocument(editV2)
    await supervisor.syncDocument({
      ...scopeG,
      syncKind: 'change',
      version: 3,
      contentChanges: [
        { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 4 } }, text: 'Y' }
      ]
    })

    // Crash and verify server replay matches exact client versions and texts for both F (v4 "abcXYZ") and G (v3 "abcXY")!
    harness.instances[0].crash(1, 'verify replay state')
    await vi.advanceTimersByTimeAsync(50)
    const replayedOpens = harness.instances[1].receivedNotifications
      .filter((n) => n.method === 'textDocument/didOpen')
      .map((n) => n.params)
    expect(replayedOpens).toEqual([
      { textDocument: { uri: uriF, languageId: 'typescript', version: 4, text: 'abcXYZ' } },
      { textDocument: { uri: uriG, languageId: 'typescript', version: 3, text: 'abcXY' } }
    ])

    await supervisor.dispose()
  })

  it('isolates concurrent multi-window client leases so auxiliary open/close/disconnect never clobbers or closes primary dirty buffers', async () => {
    vi.useFakeTimers()
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] },
      restartBaseDelayMs: 50
    })

    const docUri = 'file:///workspace/mw/src/shared.ts'
    const baseScope = {
      executionHostId: 'local',
      worktree: '/workspace/mw',
      filePath: '/workspace/mw/src/shared.ts',
      documentUri: docUri,
      languageId: 'typescript'
    }

    // 1. Primary window opens v1 ("const x = 1;") and makes an unsaved v2 edit ("const x = 10;").
    await supervisor.syncDocument({
      ...baseScope,
      clientId: 'desktop-renderer:1:1',
      syncKind: 'open',
      version: 1,
      text: 'const x = 1;'
    })
    await supervisor.syncDocument({
      ...baseScope,
      clientId: 'desktop-renderer:1:1',
      syncKind: 'change',
      version: 2,
      contentChanges: [
        { range: { start: { line: 0, character: 11 }, end: { line: 0, character: 11 } }, text: '0' }
      ]
    })

    const server = harness.instances[0]
    const countBeforeAux = server.receivedNotifications.length

    // 2. Auxiliary window opens the same URI with disk text at local v1 — must NOT clobber primary's dirty v2 buffer.
    await supervisor.syncDocument({
      ...baseScope,
      clientId: 'desktop-renderer:2:1',
      syncKind: 'open',
      version: 1,
      text: 'const x = 1;'
    })
    expect(server.receivedNotifications.length).toBe(countBeforeAux)

    // 3. Auxiliary closes tab (or re-docks) — must NOT emit didClose while primary still holds a lease.
    await supervisor.syncDocument({
      ...baseScope,
      clientId: 'desktop-renderer:2:1',
      syncKind: 'close'
    })
    expect(server.receivedNotifications.some((n) => n.method === 'textDocument/didClose')).toBe(
      false
    )

    // 4. Primary types incremental v3 delta ("const x = 100;") — applies cleanly against "const x = 10;".
    await supervisor.syncDocument({
      ...baseScope,
      clientId: 'desktop-renderer:1:1',
      syncKind: 'change',
      version: 3,
      contentChanges: [
        { range: { start: { line: 0, character: 12 }, end: { line: 0, character: 12 } }, text: '0' }
      ]
    })

    // 5. Auxiliary re-opens, types its own v2 edit ("const x = 9;"), then disconnects abruptly without explicit close.
    await supervisor.syncDocument({
      ...baseScope,
      clientId: 'desktop-renderer:2:2',
      syncKind: 'open',
      version: 1,
      text: 'const x = 1;'
    })
    await supervisor.syncDocument({
      ...baseScope,
      clientId: 'desktop-renderer:2:2',
      syncKind: 'change',
      version: 2,
      contentChanges: [
        { range: { start: { line: 0, character: 10 }, end: { line: 0, character: 11 } }, text: '9' }
      ]
    })
    // Writer switch emitted a full-text didChange with monotonic version 4 ("const x = 9;").
    const lastBeforeDisconnect = server.receivedNotifications.at(-1)
    expect(lastBeforeDisconnect).toEqual({
      method: 'textDocument/didChange',
      params: {
        textDocument: { uri: docUri, version: 4 },
        contentChanges: [{ text: 'const x = 9;' }]
      }
    })

    // Sudden disconnect of auxiliary window restores primary's dirty buffer ("const x = 100;") at version 5 without closing.
    await supervisor.releaseClientLeases('desktop-renderer:2:2')
    expect(server.receivedNotifications.at(-1)).toEqual({
      method: 'textDocument/didChange',
      params: {
        textDocument: { uri: docUri, version: 5 },
        contentChanges: [{ text: 'const x = 100;' }]
      }
    })
    expect(server.receivedNotifications.some((n) => n.method === 'textDocument/didClose')).toBe(
      false
    )

    // 6. Primary finally closes -> last lease removed -> didClose is sent.
    await supervisor.syncDocument({
      ...baseScope,
      clientId: 'desktop-renderer:1:1',
      syncKind: 'close'
    })
    expect(server.receivedNotifications.at(-1)).toEqual({
      method: 'textDocument/didClose',
      params: { textDocument: { uri: docUri } }
    })

    // 7. Remote orcad shared connection ('ws-conn-1\0desktop-sender:*'): per-window sub-leases stay isolated, and dropping 'ws-conn-1' releases all sub-leases.
    const remoteUri = 'file:///workspace/mw/src/remote.ts'
    const remoteScope = {
      ...baseScope,
      filePath: '/workspace/mw/src/remote.ts',
      documentUri: remoteUri
    }
    await supervisor.syncDocument({
      ...remoteScope,
      clientId: 'ws-conn-1\0desktop-sender:1:1',
      syncKind: 'open',
      version: 1,
      text: 'let remoteVal = 1;'
    })
    await supervisor.syncDocument({
      ...remoteScope,
      clientId: 'ws-conn-1\0desktop-sender:1:1',
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'let remoteVal = 42;' }]
    })
    const beforeRemoteAuxOpen = server.receivedNotifications.length
    await supervisor.syncDocument({
      ...remoteScope,
      clientId: 'ws-conn-1\0desktop-sender:2:1',
      syncKind: 'open',
      version: 1,
      text: 'let remoteVal = 1;'
    })
    expect(server.receivedNotifications.length).toBe(beforeRemoteAuxOpen)

    // Releasing only auxiliary sub-lease keeps primary open; dropping base 'ws-conn-1' closes remaining sub-leases.
    await supervisor.releaseClientLeases('ws-conn-1\0desktop-sender:2:1')
    expect(
      server.receivedNotifications.some(
        (n) =>
          n.method === 'textDocument/didClose' &&
          isPlainObjectRecord(n.params) &&
          isPlainObjectRecord(n.params.textDocument) &&
          n.params.textDocument.uri === remoteUri
      )
    ).toBe(false)

    await supervisor.releaseClientLeases('ws-conn-1')
    expect(server.receivedNotifications.at(-1)).toEqual({
      method: 'textDocument/didClose',
      params: { textDocument: { uri: remoteUri } }
    })

    await supervisor.dispose()
  })

  it('preserves real client leases across export/seed trust transitions, adopts unowned placeholder seeds, and never lets one connection evict another connection sharing the same clientInstanceId suffix', async () => {
    const uri = 'file:///workspace/trust/src/app.ts'
    const base = {
      filePath: '/workspace/trust/src/app.ts',
      languageId: 'typescript',
      documentUri: uri
    }

    // 1. Export + seed across trust transition preserves exact client lease so subsequent edit + close emits didClose and empties tracker.
    const beforeTransition = new LspSessionDocumentTracker()
    const sent: { method: string; params: unknown }[] = []
    let allClosedCount = 0
    const dispatch = (
      tracker: LspSessionDocumentTracker,
      sync: LspSyncDocumentParams,
      clientId?: string
    ) =>
      tracker.syncAndDispatch({
        sync,
        clientId,
        ensureReady: async () => undefined,
        currentGeneration: () => 1,
        isLive: () => true,
        send: (method, params) => sent.push({ method, params }),
        onActiveChange: () => undefined,
        onAllClosed: () => {
          allClosedCount += 1
        }
      })

    await dispatch(
      beforeTransition,
      { ...base, syncKind: 'open', version: 1, text: 'v1' },
      'desktop-renderer:1:1'
    )
    const exported = beforeTransition.exportOpenDocuments()

    const afterTransition = new LspSessionDocumentTracker()
    afterTransition.seedOpenDocuments(exported)
    afterTransition.replayAllOpen(1, (method, params) => sent.push({ method, params }))

    await dispatch(
      afterTransition,
      { ...base, syncKind: 'change', version: 2, contentChanges: [{ text: 'v2-edited' }] },
      'desktop-renderer:1:1'
    )
    await dispatch(afterTransition, { ...base, syncKind: 'close' }, 'desktop-renderer:1:1')

    expect(afterTransition.totalCount).toBe(0)
    expect(allClosedCount).toBe(1)
    expect(sent.at(-1)).toEqual({
      method: 'textDocument/didClose',
      params: { textDocument: { uri } }
    })

    // 2. Plain seed without clientLeases marks a placeholder that the first real client adopts and cleanly closes.
    const rawSeeded = new LspSessionDocumentTracker()
    rawSeeded.seedOpenDocuments([{ ...base, syncKind: 'open', version: 1, text: 'v1' }])
    rawSeeded.replayAllOpen(1, () => undefined)
    await dispatch(
      rawSeeded,
      { ...base, syncKind: 'change', version: 2, contentChanges: [{ text: 'v2' }] },
      'desktop-renderer:9:1'
    )
    await dispatch(rawSeeded, { ...base, syncKind: 'close' }, 'desktop-renderer:9:1')
    expect(rawSeeded.totalCount).toBe(0)

    // 3. Cross-connection isolation: two distinct connections with identical instance suffix ('connA\0desktop-sender:1:1' and 'connB\0desktop-sender:1:1') must BOTH keep their leases without evicting or clobbering A's dirty buffer.
    const multiConnTracker = new LspSessionDocumentTracker()
    sent.length = 0
    await dispatch(
      multiConnTracker,
      { ...base, syncKind: 'open', version: 1, text: 'abc' },
      'connA\0desktop-sender:1:1'
    )
    await dispatch(
      multiConnTracker,
      {
        ...base,
        syncKind: 'change',
        version: 2,
        contentChanges: [
          { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } }, text: 'X' }
        ]
      },
      'connA\0desktop-sender:1:1'
    )
    const sentBeforeConnB = sent.length
    await dispatch(
      multiConnTracker,
      { ...base, syncKind: 'open', version: 1, text: 'abc' },
      'connB\0desktop-sender:1:1'
    )
    // connB's open must NOT evict connA or clobber 'abcX' on the language server.
    expect(sent.length).toBe(sentBeforeConnB)

    // connA inserts 'Y' at column 4 -> applies cleanly against 'abcX' -> 'abcXY' at version 3.
    await dispatch(
      multiConnTracker,
      {
        ...base,
        syncKind: 'change',
        version: 3,
        contentChanges: [
          { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 4 } }, text: 'Y' }
        ]
      },
      'connA\0desktop-sender:1:1'
    )
    expect(multiConnTracker.exportOpenDocuments()[0]?.text).toBe('abcXY')
    expect(multiConnTracker.exportOpenDocuments()[0]?.version).toBe(3)

    // Closing connB leaves connA open; closing connA finally emits didClose.
    await dispatch(multiConnTracker, { ...base, syncKind: 'close' }, 'connB\0desktop-sender:1:1')
    expect(multiConnTracker.totalCount).toBe(1)
    await dispatch(multiConnTracker, { ...base, syncKind: 'close' }, 'connA\0desktop-sender:1:1')
    expect(multiConnTracker.totalCount).toBe(0)
    expect(sent.at(-1)).toEqual({
      method: 'textDocument/didClose',
      params: { textDocument: { uri } }
    })
  })

  it('preserves newer lease text and dirty state when a delayed async save arrives after subsequent edits', async () => {
    const uri = 'file:///workspace/stale-save/src/app.ts'
    const base = {
      worktree: '/workspace/stale-save',
      filePath: '/workspace/stale-save/src/app.ts',
      documentUri: uri,
      languageId: 'typescript'
    }
    const sent: { method: string; params: unknown }[] = []
    const tracker = new LspSessionDocumentTracker()
    const dispatch = (sync: LspSyncDocumentParams, clientId: string): Promise<void> =>
      tracker.syncAndDispatch({
        sync,
        clientId,
        ensureReady: async () => undefined,
        currentGeneration: () => 1,
        isLive: () => true,
        send: (method, payload) => {
          sent.push({ method, params: payload })
        },
        onActiveChange: () => undefined,
        onAllClosed: () => undefined
      })

    await dispatch({ ...base, syncKind: 'open', version: 1, text: 'const v = 1;' }, 'win-1')
    await dispatch(
      {
        ...base,
        syncKind: 'change',
        version: 2,
        contentChanges: [
          {
            range: { start: { line: 0, character: 10 }, end: { line: 0, character: 11 } },
            text: '2'
          }
        ]
      },
      'win-1'
    )
    const sentBeforeStaleSave = sent.length

    // Delayed save of snapshot v1 arrives after v2 edit: must NOT rewind server text or clear dirty!
    await dispatch(
      { ...base, syncKind: 'save', version: 1, savedVersion: 1, text: 'const v = 1;' },
      'win-1'
    )

    expect(sent.slice(sentBeforeStaleSave)).toEqual([
      { method: 'textDocument/didSave', params: { textDocument: { uri } } }
    ])
    expect(tracker.exportOpenDocuments()[0]?.text).toBe('const v = 2;')
    expect(tracker.exportOpenDocuments()[0]?.version).toBe(2)

    // Because win-1's lease is still dirty, an auxiliary clean open must NOT clobber 'const v = 2;'.
    const sentBeforeAuxOpen = sent.length
    await dispatch({ ...base, syncKind: 'open', version: 1, text: 'const v = 1;' }, 'win-2')
    expect(sent.length).toBe(sentBeforeAuxOpen)
    expect(tracker.exportOpenDocuments()[0]?.text).toBe('const v = 2;')

    // Subsequent incremental edit v3 applies cleanly against 'const v = 2;' -> 'const v = 20;'.
    await dispatch(
      {
        ...base,
        syncKind: 'change',
        version: 3,
        contentChanges: [
          {
            range: { start: { line: 0, character: 11 }, end: { line: 0, character: 11 } },
            text: '0'
          }
        ]
      },
      'win-1'
    )
    expect(tracker.exportOpenDocuments()[0]?.text).toBe('const v = 20;')

    // Up-to-date save at v3 includes text and clears dirty state.
    const sentBeforeFreshSave = sent.length
    await dispatch(
      { ...base, syncKind: 'save', version: 3, savedVersion: 3, text: 'const v = 20;' },
      'win-1'
    )
    expect(sent.slice(sentBeforeFreshSave)).toEqual([
      {
        method: 'textDocument/didSave',
        params: { textDocument: { uri }, text: 'const v = 20;' }
      }
    ])
  })

  it('restores dirty server lease across reconnect replay so a second window save cannot overwrite Window 1 mirror (N03)', async () => {
    const uri = 'file:///workspace/n03/src/app.ts'
    const base = {
      worktree: '/workspace/n03',
      filePath: '/workspace/n03/src/app.ts',
      documentUri: uri,
      languageId: 'typescript'
    }
    const sent: { method: string; params: unknown }[] = []
    const tracker = new LspSessionDocumentTracker()
    const dispatch = (sync: LspSyncDocumentParams, clientId: string): Promise<void> =>
      tracker.syncAndDispatch({
        sync,
        clientId,
        ensureReady: async () => undefined,
        currentGeneration: () => 1,
        isLive: () => true,
        send: (method, payload) => {
          sent.push({ method, params: payload })
        },
        onActiveChange: () => undefined,
        onAllClosed: () => undefined
      })

    // Window 1 opens A@v1 -> edits B@v2 -> receives stale save A@v1.
    await dispatch({ ...base, syncKind: 'open', version: 1, text: 'A' }, 'win-1')
    await dispatch(
      { ...base, syncKind: 'change', version: 2, contentChanges: [{ text: 'B' }] },
      'win-1'
    )
    await dispatch({ ...base, syncKind: 'save', version: 1, savedVersion: 1, text: 'A' }, 'win-1')

    // Window 1 reconnect replay sends open(v1, B) followed by full change(v2, B) to restore dirty lease.
    await dispatch({ ...base, syncKind: 'open', version: 1, text: 'B' }, 'win-1')
    await dispatch(
      { ...base, syncKind: 'change', version: 2, contentChanges: [{ text: 'B' }] },
      'win-1'
    )

    // Window 2 opens A@v1 and saves A@v1 -> must NOT overwrite Window 1's dirty B@v2 lease or active server text!
    const sentBeforeWin2 = sent.length
    await dispatch({ ...base, syncKind: 'open', version: 1, text: 'A' }, 'win-2')
    await dispatch({ ...base, syncKind: 'save', version: 1, savedVersion: 1, text: 'A' }, 'win-2')

    const exported = tracker.exportOpenDocuments()[0]
    expect(exported).toBeDefined()
    expect(exported?.text).toBe('B')
    expect(exported?.version).toBe(2)
    expect(exported?.activeClientId).toBe('win-1')
    const leases = new Map(exported?.clientLeases)
    expect(leases.get('win-1')).toEqual({ clientVersion: 2, text: 'B', dirty: true })
    expect(leases.get('win-2')).toEqual({ clientVersion: 1, text: 'A', dirty: false })
    expect(sent.slice(sentBeforeWin2)).toEqual([
      { method: 'textDocument/didSave', params: { textDocument: { uri } } }
    ])
  })

  it('prevents same-process close/reopen version collisions, preserves pure-push diagnostics across same-text continuity replay, advances lease version on same-text save, and deduplicates superseded awaiters', async () => {
    vi.useFakeTimers()
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] }
    })
    const diags: Extract<LspServerPushEvent, { type: 'diagnostics' }>[] = []
    supervisor.subscribeEvents((ev) => {
      if (ev.type === 'diagnostics') {
        diags.push(ev)
      }
    })

    const collideScope = {
      executionHostId: 'local' as const,
      worktree: '/workspace/r2',
      filePath: '/workspace/r2/collide.ts',
      documentUri: 'file:///workspace/r2/collide.ts',
      languageId: 'typescript'
    }
    const openA = await supervisor.syncDocument({
      ...collideScope,
      clientId: 'conn-1\0win-a',
      syncKind: 'open',
      version: 1,
      text: 'export const a = 1;'
    })
    const stampA = openA.sessionReceipts![0]!.documentStamp!
    expect(parseLspDocumentStamp(stampA)?.serviceGeneration).toBe(
      openA.sessionReceipts![0]!.serviceGeneration
    )
    await supervisor.syncDocument({ ...collideScope, clientId: 'conn-1\0win-a', syncKind: 'close' })

    // Reopen same URI in same process with DIFFERENT text at client version 1 -> server didOpen bumps past 1,
    // and late v1 / unversioned diagnostics from prior open MUST omit documentStamp!
    const openB = await supervisor.syncDocument({
      ...collideScope,
      clientId: 'conn-1\0win-a',
      syncKind: 'open',
      version: 1,
      text: 'export const b = 2;'
    })
    const stampB = openB.sessionReceipts![0]!.documentStamp!
    expect(stampB).not.toBe(stampA)
    const server = harness.instances[0]!
    const didOpens = server.receivedNotifications.filter((n) => n.method === 'textDocument/didOpen')
    expect(didOpens[1]?.params).toMatchObject({
      textDocument: { uri: collideScope.documentUri, version: 2, text: 'export const b = 2;' }
    })
    const diagRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }
    server.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: collideScope.documentUri,
      version: 1,
      diagnostics: [{ range: diagRange, severity: 1, message: 'late-from-A' }]
    })
    server.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: collideScope.documentUri,
      diagnostics: [{ range: diagRange, severity: 1, message: 'ambiguous-unversioned' }]
    })
    server.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: collideScope.documentUri,
      version: 2,
      diagnostics: [{ range: diagRange, severity: 1, message: 'valid-for-B' }]
    })
    await vi.waitFor(() => expect(diags).toHaveLength(3))
    expect(diags[0]?.documentStamp).toBeUndefined()
    expect(diags[1]?.documentStamp).toBeUndefined()
    expect(diags[2]?.documentStamp).toBe(stampB)

    // Same-text continuity replay on a pure-push document MUST NOT reset/suppress unversioned diagnostics,
    // and same-text save(v2) advances confirmedClientVersion to 2 while rejecting unleased saves.
    const pushScope = {
      ...collideScope,
      filePath: '/workspace/r2/push.ts',
      documentUri: 'file:///workspace/r2/push.ts'
    }
    const pushOpen1 = await supervisor.syncDocument({
      ...pushScope,
      clientId: 'conn-1\0win-a',
      syncKind: 'open',
      version: 1,
      text: 'export const purePush = 1;'
    })
    const pushStamp = pushOpen1.sessionReceipts![0]!.documentStamp!
    const replayOpen = await supervisor.syncDocument({
      ...pushScope,
      clientId: 'conn-1\0win-a',
      syncKind: 'open',
      version: 1,
      text: 'export const purePush = 1;'
    })
    expect(replayOpen.sessionReceipts?.[0]?.documentStamp).toBe(pushStamp)
    server.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: pushScope.documentUri,
      diagnostics: [{ range: diagRange, severity: 2, message: 'still-attributed' }]
    })
    await vi.waitFor(() => expect(diags).toHaveLength(4))
    expect(diags[3]?.documentStamp).toBe(pushStamp)

    const savedV2 = await supervisor.syncDocument({
      ...pushScope,
      clientId: 'conn-1\0win-a',
      syncKind: 'save',
      version: 2,
      savedVersion: 2,
      text: 'export const purePush = 1;'
    })
    expect(savedV2.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 2,
      documentStamp: pushStamp
    })
    const unleasedSave = await supervisor.syncDocument({
      ...pushScope,
      clientId: 'conn-1\0unleased',
      syncKind: 'save',
      version: 2,
      savedVersion: 2,
      text: 'export const purePush = 1;'
    })
    expect(unleasedSave.sessionReceipts?.[0]?.synced).toBe(false)

    // Superseded await for the same (clientId, documentUri) settles immediately without cancelling another client's waiter.
    const waitA1 = supervisor.syncDocument({
      ...pushScope,
      clientId: 'conn-1\0win-a',
      syncKind: 'await',
      expectedVersion: 99,
      timeoutMs: 10_000
    })
    let bSettled = false
    const waitB = supervisor
      .syncDocument({
        ...pushScope,
        clientId: 'conn-1\0win-b',
        syncKind: 'await',
        expectedVersion: 99,
        timeoutMs: 10_000
      })
      .then((res) => {
        bSettled = true
        return res
      })
    const waitA2 = supervisor.syncDocument({
      ...pushScope,
      clientId: 'conn-1\0win-a',
      syncKind: 'await',
      expectedVersion: 100,
      timeoutMs: 10_000
    })
    await expect(waitA1).resolves.toMatchObject({ awaitStatus: 'settled' })
    expect(bSettled).toBe(false)
    await supervisor.syncDocument({ ...pushScope, clientId: 'conn-1\0win-a', syncKind: 'close' })
    await expect(waitA2).resolves.toMatchObject({ awaitStatus: 'settled' })
    await supervisor.releaseClientLeases('conn-1\0win-b')
    await expect(waitB).resolves.toMatchObject({ awaitStatus: 'settled' })

    // r6: Synthetic low-version open(1,'ab!') ignores late stale save(1,'ab'), preserves 'ab!' base for v3 range '?',
    // and heals same-version full-text convergence ('a?b!'@3) even if a diverged base had occupied v3.
    const r6Scope = {
      ...collideScope,
      filePath: '/workspace/r2/r6-synthetic.ts',
      documentUri: 'file:///workspace/r2/r6-synthetic.ts'
    }
    await supervisor.syncDocument({
      ...r6Scope,
      clientId: 'conn-1\0win-r6',
      syncKind: 'open',
      version: 1,
      text: 'ab!'
    })
    await supervisor.syncDocument({
      ...r6Scope,
      clientId: 'conn-1\0win-r6',
      syncKind: 'save',
      version: 1,
      savedVersion: 1,
      text: 'ab'
    })
    const rangeV3 = await supervisor.syncDocument({
      ...r6Scope,
      clientId: 'conn-1\0win-r6',
      syncKind: 'change',
      version: 3,
      contentChanges: [
        { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, text: '?' }
      ]
    })
    expect(rangeV3.sessionReceipts?.[0]).toMatchObject({ synced: true, confirmedClientVersion: 3 })
    const wrongProbe = await supervisor.syncDocument({
      ...r6Scope,
      clientId: 'conn-1\0win-r6-wrong',
      syncKind: 'open',
      version: 1,
      text: 'a?b'
    })
    expect(wrongProbe.sessionReceipts?.[0]?.synced).toBe(false)
    const rightProbe = await supervisor.syncDocument({
      ...r6Scope,
      clientId: 'conn-1\0win-r6-right',
      syncKind: 'open',
      version: 1,
      text: 'a?b!'
    })
    expect(rightProbe.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 1
    })

    const healScope = {
      ...collideScope,
      filePath: '/workspace/r2/r6-heal.ts',
      documentUri: 'file:///workspace/r2/r6-heal.ts'
    }
    await supervisor.syncDocument({
      ...healScope,
      clientId: 'conn-1\0win-r6',
      syncKind: 'open',
      version: 1,
      text: 'ab'
    })
    await supervisor.syncDocument({
      ...healScope,
      clientId: 'conn-1\0win-r6',
      syncKind: 'change',
      version: 3,
      contentChanges: [
        { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, text: '?' }
      ]
    })
    const healed = await supervisor.syncDocument({
      ...healScope,
      clientId: 'conn-1\0win-r6',
      syncKind: 'change',
      version: 3,
      contentChanges: [{ text: 'a?b!' }]
    })
    expect(healed.sessionReceipts?.[0]).toMatchObject({ synced: true, confirmedClientVersion: 3 })
    expect(server.receivedNotifications.at(-1)).toMatchObject({
      method: 'textDocument/didChange',
      params: { contentChanges: [{ text: 'a?b!' }] }
    })

    await supervisor.dispose()
  })
})
