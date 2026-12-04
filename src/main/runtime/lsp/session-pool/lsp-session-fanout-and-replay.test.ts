import { afterEach, describe, expect, it, vi } from 'vitest'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { JsonRpcRemoteError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import { LspSessionSupervisor } from './lsp-session-supervisor'
import {
  createInMemoryLspHarness,
  PY_COMPANION_DESCRIPTOR,
  PY_PRIMARY_DESCRIPTOR,
  TS_DESCRIPTOR
} from './lsp-session-test-harness'

const NOOP_PROBE_FS = { exists: async () => false, readDirNames: async () => [] }

describe('LspSessionSupervisor multi-server fan-out, replay dedup & RPC guards', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('isolates companion server spawn failures and MethodNotFound errors during primary + companion fan-out', async () => {
    // Case A: companion binary (`ruff`) is missing on PATH -> primary (`basedpyright`) still initializes and serves requests!
    const missingCompanionHarness = createInMemoryLspHarness({
      beforeSpawn: (req) => {
        if (req.descriptor.id === 'ruff') {
          throw new Error('ruff binary not installed')
        }
      }
    })
    const registry = new LspDescriptorRegistry([PY_PRIMARY_DESCRIPTOR, PY_COMPANION_DESCRIPTOR])
    const supervisorA = new LspSessionSupervisor({
      registry,
      spawner: missingCompanionHarness.spawner,
      probeFs: NOOP_PROBE_FS
    })

    const ensuredA = await supervisorA.ensureSession({
      executionHostId: 'local',
      worktree: '/workspace/py-app',
      filePath: '/workspace/py-app/app.py',
      languageId: 'python'
    })
    expect(ensuredA.sessions.map((s) => s.serverId)).toEqual(['basedpyright'])

    const syncedA = await supervisorA.syncDocument({
      executionHostId: 'local',
      worktree: '/workspace/py-app',
      filePath: '/workspace/py-app/app.py',
      documentUri: 'file:///workspace/py-app/app.py',
      languageId: 'python',
      syncKind: 'open',
      version: 1,
      text: 'x = 1\n'
    })
    expect(syncedA.syncedSessions).toHaveLength(1)
    await supervisorA.dispose()

    // Case B: both servers run, but companion returns -32601 MethodNotFound on textDocument/definition -> primary result returned alongside companion error!
    const dualHarness = createInMemoryLspHarness()
    dualHarness.setRequestHandler((instance, method) => {
      if (method === 'textDocument/definition') {
        if (instance.request.descriptor.id === 'ruff') {
          throw new JsonRpcRemoteError({ code: -32601, message: 'Method not found' })
        }
        return [
          {
            uri: 'file:///workspace/py-app/app.py',
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
          }
        ]
      }
      return null
    })
    const supervisorB = new LspSessionSupervisor({
      registry,
      spawner: dualHarness.spawner,
      probeFs: NOOP_PROBE_FS
    })

    const fanoutRes = await supervisorB.request({
      executionHostId: 'local',
      worktree: '/workspace/py-app',
      filePath: '/workspace/py-app/app.py',
      languageId: 'python',
      method: 'textDocument/definition',
      lspParams: {
        textDocument: { uri: 'file:///workspace/py-app/app.py' },
        position: { line: 0, character: 0 }
      }
    })
    expect(fanoutRes.responses).toHaveLength(2)
    const primaryResp = fanoutRes.responses.find((r) => r.serverId === 'basedpyright')
    const companionResp = fanoutRes.responses.find((r) => r.serverId === 'ruff')
    expect(primaryResp?.error).toBeUndefined()
    expect(Array.isArray(primaryResp?.result)).toBe(true)
    expect(companionResp?.result).toBeNull()
    expect(companionResp?.error).toEqual({ code: -32601, message: 'Method not found' })

    await supervisorB.dispose()
  })

  it('never sends duplicate didOpen or double-applies incremental didChange when syncDocument races with restart replay', async () => {
    vi.useFakeTimers()
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      restartBaseDelayMs: 100
    })

    await supervisor.syncDocument({
      executionHostId: 'local',
      worktree: '/workspace/replay-race',
      filePath: '/workspace/replay-race/a.ts',
      documentUri: 'file:///workspace/replay-race/a.ts',
      languageId: 'typescript',
      syncKind: 'open',
      version: 1,
      text: 'let count = 1;'
    })

    // Crash server #1 -> enters 100ms degraded backoff.
    harness.instances[0].crash(1, 'crash before sync')
    await vi.advanceTimersByTimeAsync(0)

    // While session is degraded (not ready), client opens b.ts AND sends an incremental change to a.ts!
    const openB = supervisor.syncDocument({
      executionHostId: 'local',
      worktree: '/workspace/replay-race',
      filePath: '/workspace/replay-race/b.ts',
      documentUri: 'file:///workspace/replay-race/b.ts',
      languageId: 'typescript',
      syncKind: 'open',
      version: 1,
      text: 'export const b = true;'
    })
    const changeA = supervisor.syncDocument({
      executionHostId: 'local',
      worktree: '/workspace/replay-race',
      filePath: '/workspace/replay-race/a.ts',
      documentUri: 'file:///workspace/replay-race/a.ts',
      languageId: 'typescript',
      syncKind: 'change',
      version: 2,
      contentChanges: [
        {
          range: { start: { line: 0, character: 12 }, end: { line: 0, character: 13 } },
          text: '99'
        }
      ]
    })

    await vi.advanceTimersByTimeAsync(100)
    await Promise.all([openB, changeA])

    const restarted = harness.instances[1]
    const didOpens = restarted.receivedNotifications.filter(
      (n) => n.method === 'textDocument/didOpen'
    )
    const didChanges = restarted.receivedNotifications.filter(
      (n) => n.method === 'textDocument/didChange'
    )

    // Server #2 must receive exactly ONE didOpen per file (with a.ts at version 2 = "let count = 99;") and ZERO duplicate didChange!
    expect(didOpens).toHaveLength(2)
    expect(didChanges).toHaveLength(0)
    expect(didOpens).toEqual([
      {
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            uri: 'file:///workspace/replay-race/a.ts',
            languageId: 'typescript',
            version: 2,
            text: 'let count = 99;'
          }
        }
      },
      {
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            uri: 'file:///workspace/replay-race/b.ts',
            languageId: 'typescript',
            version: 1,
            text: 'export const b = true;'
          }
        }
      }
    ])

    await supervisor.dispose()
  })

  it('rejects lifecycle and document-sync methods on raw request and notify APIs', async () => {
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS
    })

    for (const forbidden of [
      'initialize',
      'shutdown',
      'textDocument/didOpen',
      'textDocument/didChange'
    ]) {
      await expect(
        supervisor.request({
          executionHostId: 'local',
          worktree: '/workspace/guard',
          filePath: '/workspace/guard/a.ts',
          languageId: 'typescript',
          method: forbidden
        })
      ).rejects.toThrow('managed by LspSessionSupervisor')
    }

    for (const forbidden of [
      'initialized',
      'exit',
      'textDocument/didSave',
      'textDocument/didClose'
    ]) {
      await expect(
        supervisor.notify({
          executionHostId: 'local',
          worktree: '/workspace/guard',
          filePath: '/workspace/guard/a.ts',
          languageId: 'typescript',
          method: forbidden
        })
      ).rejects.toThrow('managed by LspSessionSupervisor')
    }

    expect(harness.instances).toHaveLength(0)
    await supervisor.dispose()
  })
})
