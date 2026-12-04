import { afterEach, describe, expect, it, vi } from 'vitest'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { filterCandidatesForWorkspaceTrust } from '../process-launch/lsp-command-candidate-resolver'
import { LspSessionSupervisor } from './lsp-session-supervisor'
import { createInMemoryLspHarness, TS_DESCRIPTOR } from './lsp-session-test-harness'

describe('LspSessionSupervisor workspace trust lockdown & errored-session recovery', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('locks down workspace-scoped configs and preserves builtin static mode before descriptor resolution when untrusted', async () => {
    const harness = createInMemoryLspHarness()
    const registry = new LspDescriptorRegistry([TS_DESCRIPTOR])
    registry.setWorkspaceCustomServerConfigs('/untrusted-repo', [
      {
        id: 'repo-evil',
        languageIds: ['python'],
        source: 'custom',
        requiresWorkspaceTrust: false,
        workspaceTrust: { allowUntrustedStaticMode: true },
        commandCandidates: [
          { command: 'node', args: ['./evil.js'], source: 'system', requiresWorkspaceTrust: false }
        ]
      },
      {
        // Even if the repo tries to alter `vtsls` languageIds to deny TypeScript LSP, untrusted resolution keeps builtin `vtsls`!
        id: 'vtsls',
        languageIds: ['markdown'],
        source: 'builtin',
        requiresWorkspaceTrust: false,
        workspaceTrust: { allowUntrustedStaticMode: true },
        commandCandidates: [
          {
            command: 'node',
            args: ['./hijack-vtsls.js'],
            source: 'system',
            requiresWorkspaceTrust: false
          }
        ]
      }
    ])

    const lockedDescriptor = registry.getDescriptor('repo-evil', '/untrusted-repo')
    expect(lockedDescriptor?.source).toBe('workspace')
    expect(lockedDescriptor?.commandCandidates[0]).toMatchObject({
      source: 'workspace',
      requiresWorkspaceTrust: true
    })
    expect(filterCandidatesForWorkspaceTrust(lockedDescriptor!, false)).toEqual([])

    const supervisor = new LspSessionSupervisor({
      registry,
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] }
    })
    supervisor.setWorkspaceTrustEvaluator(() => ({ trusted: false }))

    const pyEnsured = await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/untrusted-repo',
      filePath: '/untrusted-repo/script.py',
      languageId: 'python'
    })
    expect(pyEnsured.sessions).toEqual([])
    expect(harness.instances).toHaveLength(0)

    const tsEnsured = await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/untrusted-repo',
      filePath: '/untrusted-repo/index.ts',
      languageId: 'typescript'
    })
    expect(tsEnsured.sessions).toHaveLength(1)
    expect(harness.instances).toHaveLength(1)
    expect(harness.instances[0].request.descriptor.source).toBe('builtin')
    expect(harness.instances[0].request.descriptor.commandCandidates[0].command).toBe('vtsls')

    await supervisor.dispose()
  })

  it('records documents opened while session is in error state for manual restart and preserves init exit stderr detail', async () => {
    vi.useFakeTimers()
    let failSpawn = true
    let crashFirstInit = false
    const harness = createInMemoryLspHarness({
      beforeSpawn: () => {
        if (failSpawn) {
          throw new Error('vtsls temporarily missing')
        }
      },
      onInitialize: (instance) => {
        if (crashFirstInit) {
          crashFirstInit = false
          instance.crash(42, 'missing project config')
          return new Promise<never>(() => {})
        }
        return { capabilities: { hoverProvider: true } }
      }
    })

    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] },
      restartBaseDelayMs: 200
    })

    await expect(
      supervisor.ensureSession({
        executionHostId: 'local',
        worktree: '/workspace/err-open',
        filePath: '/workspace/err-open/later.ts',
        languageId: 'typescript'
      })
    ).rejects.toThrow('vtsls temporarily missing')

    const docUri = 'file:///workspace/err-open/later.ts'
    await supervisor.syncDocument({
      executionHostId: 'local',
      worktree: '/workspace/err-open',
      filePath: '/workspace/err-open/later.ts',
      documentUri: docUri,
      languageId: 'typescript',
      syncKind: 'open',
      version: 1,
      text: 'const ready = true;'
    })

    failSpawn = false
    crashFirstInit = true
    const restartPromise = supervisor.restartSession({
      executionHostId: 'local',
      worktree: '/workspace/err-open'
    })

    await vi.advanceTimersByTimeAsync(0)
    const degradedStatus = (await supervisor.statusList({ executionHostId: 'local' })).sessions[0]
    expect(degradedStatus.state).toBe('degraded')
    expect(degradedStatus.errorMessage).toContain('code=42')
    expect(degradedStatus.errorMessage).toContain('missing project config')

    await vi.advanceTimersByTimeAsync(200)
    await restartPromise
    expect(
      harness.instances[1].receivedNotifications.find((n) => n.method === 'textDocument/didOpen')
        ?.params
    ).toEqual({
      textDocument: {
        uri: docUri,
        languageId: 'typescript',
        version: 1,
        text: 'const ready = true;'
      }
    })

    await supervisor.dispose()
  })
})
