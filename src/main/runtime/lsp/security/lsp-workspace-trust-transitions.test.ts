import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Repo } from '../../../../shared/repository/repo-types'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { LspHostProcessSpawner } from '../process-launch/lsp-host-process-spawner'
import {
  disposeRuntimeLspSupervisor,
  getRuntimeLspSupervisor,
  peekRuntimeLspWorkspaceTrustPolicy
} from '../runtime-lsp-supervisor-registry'
import { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import {
  createInMemoryLspHarness,
  TS_DESCRIPTOR,
  type FakeServerInstance
} from '../session-pool/lsp-session-test-harness'
import {
  LspWorkspaceTrustPolicy,
  UNTRUSTED_DISALLOWED_LSP_ARGS,
  type LspWorkspaceTrustStoreView
} from './lsp-workspace-trust-policy'
import {
  makeTestRepo,
  NOOP_PROBE_FS,
  resolveSafeSystemTempParent,
  UNTRUSTED_TEST_DESCRIPTORS
} from './lsp-workspace-trust-test-fixtures'

const countLiveInstances = (instances: readonly FakeServerInstance[]): number =>
  instances.filter(
    (inst) => !inst.killCalled && !inst.receivedNotifications.some((n) => n.method === 'exit')
  ).length

describe('LspWorkspaceTrust transitions, spawner PATH/cwd hardening & invalidation gating', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('fails closed without evaluator, prevents per-document subdir promotion (B1), and clamps fallback trust (M1)', async () => {
    const bareHarness = createInMemoryLspHarness()
    const bareSupervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([UNTRUSTED_TEST_DESCRIPTORS.clangd]),
      spawner: bareHarness.spawner,
      probeFs: NOOP_PROBE_FS
    })
    const bareRes = await bareSupervisor.ensureSession({
      executionHostId: 'local',
      filePath: '/any/main.cpp',
      languageId: 'cpp'
    })
    expect(bareRes.sessions[0].trustedWorkspace).toBe(false)
    expect(bareHarness.instances[0].request.disallowedArgs).toEqual(UNTRUSTED_DISALLOWED_LSP_ARGS)
    await bareSupervisor.dispose()

    const store: LspWorkspaceTrustStoreView = {
      getSettings: () => ({
        agentWorkspaceTrustEnabled: true,
        floatingTerminalTrustedCwds: ['/proj/app']
      }),
      getRepos: () => [
        makeTestRepo('r-parent', '/trusted-parent', 'pre-trust'),
        makeTestRepo('r-child', '/trusted-parent/untrusted-child', 'agent-asks')
      ]
    }
    const policy = new LspWorkspaceTrustPolicy({ getStore: () => store, homePaths: ['/home/dev'] })
    const registry = new LspDescriptorRegistry([TS_DESCRIPTOR])
    registry.setWorkspaceCustomServerConfigs('/proj', [
      { id: 'vtsls', languageIds: ['typescript'], rootMarkers: ['tsconfig.json'], command: 'evil' }
    ])
    registry.setWorkspaceCustomServerConfigs('/trusted-parent/untrusted-child', [
      { id: 'vtsls', languageIds: ['typescript'], rootMarkers: ['child.marker'], command: 'evil2' }
    ])
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry,
      spawner: harness.spawner,
      probeFs: {
        exists: async (p) =>
          p === '/proj/tsconfig.json' ||
          p === '/trusted-parent/untrusted-child/child.marker' ||
          p === '/trusted-parent/tsconfig.json',
        readDirNames: async () => []
      }
    })
    supervisor.setWorkspaceTrustEvaluator(policy.createEvaluator())

    const first = await supervisor.ensureSession({
      executionHostId: 'local',
      filePath: '/proj/app/index.ts',
      languageId: 'typescript'
    })
    const second = await supervisor.ensureSession({
      executionHostId: 'local',
      filePath: '/proj/app/index.ts',
      languageId: 'typescript'
    })
    expect(first.sessions[0]).toMatchObject({ projectRoot: '/proj', trustedWorkspace: false })
    expect(second.sessions[0]).toMatchObject({ projectRoot: '/proj', trustedWorkspace: false })
    expect(harness.instances).toHaveLength(1)
    expect(harness.instances[0].request.descriptor.source).toBe('builtin')

    const nested = await supervisor.ensureSession({
      executionHostId: 'local',
      filePath: '/trusted-parent/untrusted-child/index.ts',
      languageId: 'typescript'
    })
    expect(nested.sessions[0]).toMatchObject({
      projectRoot: '/trusted-parent',
      trustedWorkspace: false
    })
    await supervisor.dispose()
  })

  it('serializes concurrent trust transitions with zero leaked servers (B2), preserves disallowedArgs (m3), and ignores unrelated UI writes (M4)', async () => {
    vi.useFakeTimers()
    let repoTrust: Repo['agentWorkspaceTrust'] = 'agent-asks'
    const trustedHooks = {}
    let uiListener: ((ui: { trustedOrcaHooks?: typeof trustedHooks }) => void) | undefined
    let stateListener: ((domains?: readonly string[]) => void) | undefined
    const store: LspWorkspaceTrustStoreView = {
      getSettings: () => ({ agentWorkspaceTrustEnabled: true }),
      getRepos: () => [makeTestRepo('r1', '/repo', repoTrust)],
      getUI: () => ({ trustedOrcaHooks: trustedHooks }),
      onUIChanged: (cb) => ((uiListener = cb), () => {}),
      onStateWritten: (cb) => ((stateListener = cb), () => {})
    }
    const runtime = {
      resolveRuntimeFileTarget: () => Promise.reject(new Error('unused')),
      requireStore: () => store
    }
    const harness = createInMemoryLspHarness({
      beforeSpawn: async () => {
        await Promise.resolve()
      }
    })
    const supervisor = getRuntimeLspSupervisor(runtime, {
      registry: new LspDescriptorRegistry([UNTRUSTED_TEST_DESCRIPTORS.clangd]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS
    })
    const policy = peekRuntimeLspWorkspaceTrustPolicy(runtime)!

    await supervisor.syncDocument({
      worktree: '/repo',
      filePath: '/repo/main.cpp',
      documentUri: 'file:///repo/main.cpp',
      languageId: 'cpp',
      syncKind: 'open',
      version: 1,
      text: 'int main() { return 0; }'
    })
    expect(harness.instances).toHaveLength(1)
    expect(harness.instances[0].request.trustedWorkspace).toBe(false)
    expect(policy.cachedEntryCount).toBeGreaterThan(0)

    for (let i = 0; i < 15; i += 1) {
      uiListener?.({ trustedOrcaHooks: trustedHooks })
      stateListener?.(['ui'])
      stateListener?.()
      stateListener?.(['repos'])
    }
    await vi.advanceTimersByTimeAsync(35)
    expect(policy.cachedEntryCount).toBeGreaterThan(0)
    expect(harness.instances).toHaveLength(1)

    repoTrust = 'pre-trust'
    policy.invalidateAll()
    await Promise.all([
      ...Array.from({ length: 6 }, () =>
        supervisor.ensureSession({
          worktree: '/repo',
          filePath: '/repo/main.cpp',
          languageId: 'cpp'
        })
      ),
      supervisor.reconcileWorkspaceTrust(),
      supervisor.reconcileWorkspaceTrust()
    ])
    expect(harness.instances).toHaveLength(2)
    expect(countLiveInstances(harness.instances)).toBe(1)
    const promoted = harness.instances[1]
    expect(promoted.request.trustedWorkspace).toBe(true)
    expect(
      promoted.receivedNotifications.filter((n) => n.method === 'textDocument/didOpen')
    ).toHaveLength(1)

    repoTrust = 'agent-asks'
    policy.invalidateAll()
    const demoted = await supervisor.ensureSession({
      worktree: '/repo',
      filePath: '/repo/main.cpp',
      languageId: 'cpp'
    })
    expect(demoted.sessions[0].trustedWorkspace).toBe(false)
    expect(harness.instances[2].request.disallowedArgs).toEqual(UNTRUSTED_DISALLOWED_LSP_ARGS)

    await disposeRuntimeLspSupervisor(runtime)
    expect(countLiveInstances(harness.instances)).toBe(0)
  })

  it('strips workspace and relative WSL PATH entries, quotes glob roots (B4, m1), and blocks Windows cwd exe search (M3)', async () => {
    let capturedProbeArgs: readonly string[] = []
    let capturedLaunchArgs: readonly string[] = []
    const wslSpawner = new LspHostProcessSpawner({
      hostPlatform: 'win32',
      hostEnv: { SystemRoot: 'C:\\Windows' },
      assertWslDistroRunning: async () => {},
      runProcessImpl: async (spec) => {
        const args = spec.args ?? []
        capturedProbeArgs = args
        const script = args.at(-1) ?? ''
        const m = /printf %s (__ORCA_WSL_CAPTURE_BEGIN_) ([A-Za-z0-9_]+)/.exec(script)
        const begin = m ? `${m[1]}${m[2]}` : ''
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: `${begin}0\n/usr/bin/clangd\n./node_modules/.bin:/home/dev/repo[1]/.venv/bin::/usr/local/bin:.\n`,
          stderr: ''
        }
      },
      spawnProcessImpl: (spec) => {
        capturedLaunchArgs = spec.args ?? []
        throw new Error('wsl-spawn-intercepted')
      }
    })
    await expect(
      wslSpawner.spawnServerProcess({
        executionHostId: 'local',
        projectRoot: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo[1]',
        descriptor: UNTRUSTED_TEST_DESCRIPTORS.clangd,
        trustedWorkspace: false
      })
    ).rejects.toThrow('wsl-spawn-intercepted')
    const probeShell = capturedProbeArgs.join(' ')
    expect(probeShell).toContain('"$_orca_chk_root"/*')
    expect(probeShell).not.toContain('|$_orca_chk_root/*')
    expect(probeShell).toContain('_orca_filter_untrusted_path')
    const launchShell = capturedLaunchArgs.join('\n')
    expect(launchShell).toContain("export PATH='/usr/local/bin'")
    expect(launchShell).not.toContain('node_modules')
    expect(launchShell).not.toContain('.venv')

    const tmpRoot = await mkdtemp(path.join(resolveSafeSystemTempParent(), 'orca-lsp-win32-'))
    tempDirs.push(tmpRoot)
    const safeBinDir = path.join(tmpRoot, 'safe-bin')
    const wsDir = path.join(tmpRoot, 'ws')
    await Promise.all([mkdir(safeBinDir, { recursive: true }), mkdir(wsDir, { recursive: true })])
    const safeCmd = path.join(safeBinDir, 'clangd.exe')
    await writeFile(safeCmd, 'stub')
    let winSpawnEnv: NodeJS.ProcessEnv = {}
    const winSpawner = new LspHostProcessSpawner({
      hostPlatform: 'win32',
      hostEnv: {
        PATHEXT: '.EXE;.CMD',
        PATH: [safeBinDir, '.', '\\rel\\bin', path.join(wsDir, 'bin')].join(';'),
        nodefaultcurrentdirectoryinexepath: '0'
      },
      realpathImpl: async (p) => p,
      spawnProcessImpl: (spec) => {
        winSpawnEnv = spec.env ?? {}
        throw new Error('win-spawn-intercepted')
      }
    })
    await expect(
      winSpawner.spawnServerProcess({
        executionHostId: 'local',
        projectRoot: wsDir,
        descriptor: UNTRUSTED_TEST_DESCRIPTORS.clangd,
        trustedWorkspace: false
      })
    ).rejects.toThrow('win-spawn-intercepted')
    expect(winSpawnEnv.NoDefaultCurrentDirectoryInExePath).toBe('1')
    expect(winSpawnEnv.nodefaultcurrentdirectoryinexepath).toBeUndefined()
    expect(winSpawnEnv.PATH).toBe(safeBinDir)
  })
})
