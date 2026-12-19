import { afterEach, describe, expect, it, vi } from 'vitest'
import { BASEDPYRIGHT_SERVER_DESCRIPTOR } from '../../../../shared/lsp/server-descriptors/builtin/basedpyright-server-descriptor'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { JsonRpcRemoteError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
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

  it('pushes sanitized initial workspace/didChangeConfiguration after initialized to unblock pyright-style servers', async () => {
    const unlockedByServer = new Map<number, Promise<void>>()
    const unlockResolvers = new Map<number, () => void>()
    const harness = createInMemoryLspHarness({
      onInitialize: (instance) => {
        let resolve!: () => void
        unlockedByServer.set(
          instance.id,
          new Promise<void>((r) => {
            resolve = r
          })
        )
        unlockResolvers.set(instance.id, resolve)
        instance.serverChannel.onNotification((method) => {
          if (method === 'workspace/didChangeConfiguration') {
            unlockResolvers.get(instance.id)?.()
          }
        })
        return {
          capabilities: {
            hoverProvider: true,
            semanticTokensProvider: {
              legend: { tokenTypes: ['variable'], tokenModifiers: [] },
              full: true
            }
          }
        }
      }
    })
    harness.setRequestHandler(async (instance, method) => {
      // Simulate basedpyright <= 1.38.1 awaiting workspace.isInitialized until didChangeConfiguration arrives.
      await unlockedByServer.get(instance.id)
      if (method === 'textDocument/hover') {
        return { contents: { kind: 'markdown', value: '(variable) x: int' } }
      }
      return { data: [0, 0, 1, 0, 0] }
    })

    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([BASEDPYRIGHT_SERVER_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      pythonProbeDeps: {
        platform: 'linux',
        env: {},
        probeFs: {
          isExecutable: async (p) => p === '/workspace/py-trusted/.venv/bin/python',
          isFile: async () => false,
          readFile: async () => ''
        }
      },
      defaultRequestTimeoutMs: 500
    })
    supervisor.setWorkspaceTrustEvaluator(({ projectRoot }) => ({
      trusted: projectRoot === '/workspace/py-trusted'
    }))

    const trustedHover = await supervisor.request({
      executionHostId: 'local',
      worktree: '/workspace/py-trusted',
      filePath: '/workspace/py-trusted/main.py',
      languageId: 'python',
      method: 'textDocument/hover',
      lspParams: {
        textDocument: { uri: 'file:///workspace/py-trusted/main.py' },
        position: { line: 0, character: 0 }
      }
    })
    expect(trustedHover.responses).toHaveLength(1)
    expect(trustedHover.responses[0].error).toBeUndefined()
    expect(trustedHover.responses[0].result).toEqual({
      contents: { kind: 'markdown', value: '(variable) x: int' }
    })

    const trustedInitNotifs = harness.instances[0].receivedNotifications.slice(0, 2)
    expect(trustedInitNotifs.map((n) => n.method)).toEqual([
      'initialized',
      'workspace/didChangeConfiguration'
    ])
    expect(trustedInitNotifs[1].params).toMatchObject({
      settings: {
        python: { pythonPath: '/workspace/py-trusted/.venv/bin/python' },
        basedpyright: { analysis: { semanticTokens: true } }
      }
    })

    await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/workspace/py-untrusted',
      filePath: '/workspace/py-untrusted/main.py',
      languageId: 'python'
    })
    const untrustedConfigNotif = harness.instances[1].receivedNotifications.find(
      (n) => n.method === 'workspace/didChangeConfiguration'
    )
    const untrustedSettings =
      isPlainObjectRecord(untrustedConfigNotif?.params) &&
      isPlainObjectRecord(untrustedConfigNotif.params.settings)
        ? untrustedConfigNotif.params.settings
        : {}
    expect(untrustedSettings).toMatchObject({
      basedpyright: { importStrategy: 'useBundled', analysis: { importStrategy: 'useBundled' } }
    })
    expect(
      isPlainObjectRecord(untrustedSettings.python)
        ? untrustedSettings.python.pythonPath
        : undefined
    ).toBeUndefined()

    await supervisor.dispose()
  })

  it('routes fan-out requests only to sessions declaring matching static or dynamic capabilities', async () => {
    const harness = createInMemoryLspHarness({
      onInitialize: (instance) => {
        if (instance.request.descriptor.id === 'ruff') {
          return {
            capabilities: {
              hoverProvider: true,
              documentFormattingProvider: true
            }
          }
        }
        return {
          capabilities: {
            hoverProvider: true,
            definitionProvider: true,
            semanticTokensProvider: {
              legend: { tokenTypes: ['variable'], tokenModifiers: [] },
              full: true
            }
          }
        }
      }
    })
    harness.setRequestHandler((instance, method) => ({
      from: instance.request.descriptor.id,
      method
    }))

    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([PY_PRIMARY_DESCRIPTOR, PY_COMPANION_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS
    })
    const docScope = {
      executionHostId: 'local',
      worktree: '/workspace/py-caps',
      filePath: '/workspace/py-caps/main.py',
      languageId: 'python'
    }

    const semRes = await supervisor.request({
      ...docScope,
      method: 'textDocument/semanticTokens/full',
      lspParams: { textDocument: { uri: 'file:///workspace/py-caps/main.py' } }
    })
    expect(semRes.responses.map((r) => r.serverId)).toEqual(['basedpyright'])

    const fmtRes = await supervisor.request({
      ...docScope,
      method: 'textDocument/formatting',
      lspParams: { textDocument: { uri: 'file:///workspace/py-caps/main.py' } }
    })
    expect(fmtRes.responses.map((r) => r.serverId)).toEqual(['ruff'])

    const hoverRes = await supervisor.request({
      ...docScope,
      method: 'textDocument/hover',
      lspParams: {
        textDocument: { uri: 'file:///workspace/py-caps/main.py' },
        position: { line: 0, character: 0 }
      }
    })
    expect(hoverRes.responses.map((r) => r.serverId).sort()).toEqual(['basedpyright', 'ruff'])

    const rangeRes = await supervisor.request({
      ...docScope,
      method: 'textDocument/semanticTokens/range',
      lspParams: { textDocument: { uri: 'file:///workspace/py-caps/main.py' } }
    })
    expect(rangeRes.responses).toEqual([])

    const bpInstance = harness.instances.find((i) => i.request.descriptor.id === 'basedpyright')!
    const ruffInstance = harness.instances.find((i) => i.request.descriptor.id === 'ruff')!
    expect(
      ruffInstance.receivedRequests.some((r) => r.method === 'textDocument/semanticTokens/full')
    ).toBe(false)
    expect(bpInstance.receivedRequests.some((r) => r.method === 'textDocument/formatting')).toBe(
      false
    )

    // Dynamic registration unlocks routing without restarting the session.
    await bpInstance.serverChannel.sendRequest('client/registerCapability', {
      registrations: [
        {
          id: 'dyn-inlay',
          method: 'textDocument/inlayHint',
          registerOptions: { documentSelector: [{ language: 'python' }] }
        }
      ]
    })
    const inlayRes = await supervisor.request({
      ...docScope,
      method: 'textDocument/inlayHint',
      lspParams: { textDocument: { uri: 'file:///workspace/py-caps/main.py' } }
    })
    expect(inlayRes.responses.map((r) => r.serverId)).toEqual(['basedpyright'])

    // Explicit serverId bypasses capability filtering.
    const explicitRes = await supervisor.request({
      ...docScope,
      serverId: 'ruff',
      method: 'textDocument/semanticTokens/full',
      lspParams: { textDocument: { uri: 'file:///workspace/py-caps/main.py' } }
    })
    expect(explicitRes.responses.map((r) => r.serverId)).toEqual(['ruff'])

    await supervisor.dispose()
  })
})
