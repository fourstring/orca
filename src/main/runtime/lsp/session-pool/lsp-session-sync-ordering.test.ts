import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LspSyncDocumentParams } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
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
    expect(fMethods.slice(0, 6)).toEqual([
      'initialized',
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
})
