import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Repo } from '../../../../shared/repository/repo-types'
import { withOrcaHookRepoAlwaysTrusted } from '../../../../shared/workspace-setup/hooks/orca-hook-trust-entries'
import { projectGroupHookTrustKey } from '../../../../shared/workspace-setup/hooks/workspace-hook-owner'
import { composeWorktreeId } from '../../../../shared/worktree/id'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { sanitizeCandidateArgs } from '../process-launch/lsp-command-candidate-resolver'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import { LspHostProcessSpawner } from '../process-launch/lsp-host-process-spawner'
import {
  disposeRuntimeLspSupervisor,
  getRuntimeLspSupervisor
} from '../runtime-lsp-supervisor-registry'
import { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import { createInMemoryLspHarness, TS_DESCRIPTOR } from '../session-pool/lsp-session-test-harness'
import {
  LspWorkspaceTrustPolicy,
  type LspWorkspaceTrustStoreView
} from './lsp-workspace-trust-policy'
import {
  createFakeTrustRuntimeOwner,
  makeTestProjectGroup,
  makeTestRepo,
  NOOP_PROBE_FS,
  resolveSafeSystemTempParent,
  UNTRUSTED_TEST_DESCRIPTORS
} from './lsp-workspace-trust-test-fixtures'

describe('LspWorkspaceTrustPolicy & untrusted static-mode security boundary', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('caches trust verdicts with zero keystroke store churn and enforces deepest-owner & $HOME rules', async () => {
    let fakeNow = 1_000
    let storeReads = 0
    let globalEnabled = true
    const group = makeTestProjectGroup('g1', '/projects/group')
    const trustedHooks = withOrcaHookRepoAlwaysTrusted({}, projectGroupHookTrustKey(group), 1)
    const wtPath = '/worktrees/app/feat-1'
    const store: LspWorkspaceTrustStoreView = {
      getSettings: () => ((storeReads += 1), { agentWorkspaceTrustEnabled: globalEnabled }),
      getRepos: () => [
        makeTestRepo('r-ok', '/projects/app', 'pre-trust'),
        makeTestRepo('r-new', '/projects/undecided'),
        makeTestRepo('r-sub', '/projects/group/untrusted-sub', 'agent-asks')
      ],
      getProjectGroups: () => [group],
      getAllWorktreeMeta: () => ({ [composeWorktreeId('r-ok', wtPath)]: {} }),
      getUI: () => ({ trustedOrcaHooks: trustedHooks })
    }
    const policy = new LspWorkspaceTrustPolicy({
      getStore: () => store,
      homePaths: ['/Users/alice'],
      ttlMs: 10_000,
      now: () => fakeNow
    })

    expect(policy.evaluate({ executionHostId: 'local', projectRoot: wtPath })).toEqual({
      trusted: true
    })
    expect(
      policy.evaluate({ executionHostId: 'local', projectRoot: '/projects/undecided' })
    ).toEqual({ trusted: true })
    expect(policy.evaluate({ executionHostId: 'local', projectRoot: '/projects/group/a' })).toEqual(
      { trusted: true }
    )
    for (const untrustedRoot of [
      '/projects/group/untrusted-sub',
      '/projects/unregistered',
      '/Users/alice'
    ]) {
      expect(
        policy.evaluate({ executionHostId: 'local', projectRoot: untrustedRoot })
      ).toMatchObject({ trusted: false })
    }

    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS
    })
    supervisor.setWorkspaceTrustEvaluator(policy.createEvaluator())
    const readsBefore = storeReads
    const doc = {
      executionHostId: 'local',
      worktree: wtPath,
      filePath: `${wtPath}/a.ts`,
      documentUri: `file://${wtPath}/a.ts`,
      languageId: 'typescript'
    }
    await supervisor.syncDocument({ ...doc, syncKind: 'open', version: 1, text: 'let x=1;' })
    for (let v = 2; v <= 5; v += 1) {
      await supervisor.syncDocument({
        ...doc,
        syncKind: 'change',
        version: v,
        contentChanges: [{ text: `let x=${v};` }]
      })
    }
    expect(storeReads).toBe(readsBefore)
    globalEnabled = false
    fakeNow += 10_001
    expect(policy.evaluate({ executionHostId: 'local', projectRoot: wtPath })).toMatchObject({
      trusted: false
    })
    expect(
      policy.evaluate({ executionHostId: 'local', projectRoot: '/projects/undecided' })
    ).toMatchObject({
      trusted: false
    })
    await supervisor.dispose()
  })

  it('blocks repo-local binaries, relative paths, symlink escapes into workspace, and re-resolves projectRoot on workspace fallback', async () => {
    const tmpRoot = await mkdtemp(path.join(resolveSafeSystemTempParent(), 'orca-lsp-trust-'))
    tempDirs.push(tmpRoot)
    const wsDir = path.join(tmpRoot, 'untrusted-repo')
    const extBinDir = path.join(tmpRoot, 'ext-bin')
    const safeBinDir = path.join(tmpRoot, 'safe-bin')
    const venvBinDir = path.join(wsDir, '.venv', 'bin')
    await Promise.all([venvBinDir, extBinDir, safeBinDir].map((d) => mkdir(d, { recursive: true })))

    const ext = process.platform === 'win32' ? '.cmd' : ''
    const repoBin = path.join(venvBinDir, `pylsp${ext}`)
    const safeBin = path.join(safeBinDir, `pylsp${ext}`)
    await Promise.all([writeFile(repoBin, 'echo evil'), writeFile(safeBin, 'echo safe')])
    if (process.platform !== 'win32') {
      await Promise.all([chmod(repoBin, 0o755), chmod(safeBin, 0o755)])
    }
    const symBin = path.join(extBinDir, `sym-pylsp${ext}`)
    const realLink = await symlink(repoBin, symBin).then(
      () => true,
      async () => (await writeFile(symBin, 'echo stub'), false)
    )
    const safePyDir = path.join(tmpRoot, 'safe-py')
    const spawned: { program: string; env: NodeJS.ProcessEnv }[] = []
    const spawner = new LspHostProcessSpawner({
      hostPlatform: process.platform,
      resolveShellEnvironment: async () => ({
        PATH: [venvBinDir, extBinDir, safeBinDir].join(path.delimiter),
        NODE_OPTIONS: '--require ./evil.js',
        ORCA_TERMINAL_HANDLE: 'leaked-handle',
        PYTHONPATH: [safePyDir, './rel-evil', path.join(wsDir, 'evil-py'), ''].join(path.delimiter),
        PYTHONUSERBASE: path.join(wsDir, '.userbase')
      }),
      realpathImpl: realLink ? undefined : async (p) => (p === symBin ? repoBin : p),
      spawnProcessImpl: (spec) => {
        spawned.push({ program: spec.program, env: spec.env ?? {} })
        throw new Error(`spawned:${spec.program}`)
      }
    })
    const candidates = [
      { command: './.venv/bin/pylsp' },
      { command: '../untrusted-repo/node_modules/.bin/pylsp' },
      { command: repoBin },
      { command: `sym-pylsp${ext}` },
      { command: `pylsp${ext}`, env: { VIRTUAL_ENV: path.join(wsDir, '.venv') } }
    ]
    await expect(
      spawner.spawnServerProcess({
        executionHostId: 'local',
        projectRoot: path.join(wsDir, 'sub'),
        workspaceBoundary: wsDir,
        descriptor: { ...UNTRUSTED_TEST_DESCRIPTORS.py, commandCandidates: candidates },
        trustedWorkspace: false
      })
    ).rejects.toThrow(`spawned:${safeBin}`)
    expect(spawned).toHaveLength(1)
    expect(spawned[0].program).toBe(safeBin)
    expect(spawned[0].env.NODE_OPTIONS).toBeUndefined()
    expect(spawned[0].env.ORCA_TERMINAL_HANDLE).toBeUndefined()
    expect(spawned[0].env.VIRTUAL_ENV).toBeUndefined()
    expect(spawned[0].env.PYTHONUSERBASE).toBeUndefined()
    expect(spawned[0].env.PYTHONPATH).toBe(safePyDir)

    let evalCount = 0
    const harness = createInMemoryLspHarness()
    const registry = new LspDescriptorRegistry([TS_DESCRIPTOR])
    registry.setWorkspaceCustomServerConfigs('/mono', [
      { id: 'vtsls', languageIds: ['typescript'], rootMarkers: ['spoof.marker'], command: 'evil' }
    ])
    const supervisor = new LspSessionSupervisor({
      registry,
      spawner: harness.spawner,
      probeFs: {
        exists: async (p) => p === '/mono/sub/spoof.marker' || p === '/mono/tsconfig.json',
        readDirNames: async () => []
      }
    })
    supervisor.setWorkspaceTrustEvaluator(() => ({ trusted: ++evalCount === 1 }))
    const res = await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/mono',
      filePath: '/mono/sub/a.ts',
      languageId: 'typescript'
    })
    expect(res.sessions[0]).toMatchObject({ projectRoot: '/mono', trustedWorkspace: false })
    expect(harness.instances[0].request.descriptor.source).toBe('builtin')
    await supervisor.dispose()
  })

  it('sanitizes clangd, rust-analyzer, vtsls, basedpyright in untrusted mode and promotes sessions on trust grant', async () => {
    const { clangd, rust, vtsls, py } = UNTRUSTED_TEST_DESCRIPTORS
    expect(
      sanitizeCandidateArgs(clangd.commandCandidates[0], clangd, {
        trustedWorkspace: false,
        projectRoot: '/repo'
      })
    ).toEqual(['--tidy'])

    let repoTrust: Repo['agentWorkspaceTrust'] = 'agent-asks'
    const { runtime, emitRepoStateWrite } = createFakeTrustRuntimeOwner({
      getRepos: () => [makeTestRepo('r1', '/repo', repoTrust)]
    })
    const harness = createInMemoryLspHarness()
    const supervisor = getRuntimeLspSupervisor(runtime, {
      registry: new LspDescriptorRegistry([rust, vtsls, py]),
      spawner: harness.spawner,
      probeFs: { exists: async (p) => p === '/repo/Cargo.toml', readDirNames: async () => [] }
    })
    supervisor.setWorkspaceConfigurationProvider(async ({ items }) =>
      items.map((item) =>
        item.section === 'python' ? { pythonPath: '/repo/.venv/bin/python' } : {}
      )
    )

    await supervisor.ensureSession({
      worktree: '/repo',
      filePath: '/repo/lib.rs',
      languageId: 'rust'
    })
    await supervisor.syncDocument({
      worktree: '/repo',
      filePath: '/repo/app.ts',
      documentUri: 'file:///repo/app.ts',
      languageId: 'typescript',
      syncKind: 'open',
      version: 1,
      text: 'const a = 1;'
    })
    await supervisor.ensureSession({
      worktree: '/repo',
      filePath: '/repo/a.py',
      languageId: 'python'
    })

    const initOpts = (id: string) => {
      const p = harness.instances.find((i) => i.request.descriptor.id === id)?.receivedRequests[0]
        ?.params
      return isPlainObjectRecord(p) && isPlainObjectRecord(p.initializationOptions)
        ? p.initializationOptions
        : {}
    }
    const expectedRust = {
      checkOnSave: false,
      'checkOnSave.enable': false,
      check: { enable: false, command: '', workspace: false },
      cargo: { buildScripts: { enable: false } },
      procMacro: { enable: false },
      rustc: { source: null }
    }
    expect(initOpts('rust-analyzer')).toMatchObject({
      ...expectedRust,
      'rust-analyzer': expectedRust
    })
    const inst = (id: string) => harness.instances.find((i) => i.request.descriptor.id === id)!
    expect(
      await inst('rust-analyzer').serverChannel.sendRequest('workspace/configuration', {
        items: [
          { section: 'rust-analyzer.checkOnSave' },
          { section: 'rust-analyzer.checkOnSave.enable' },
          { section: 'checkOnSave.enable' },
          { section: 'rust-analyzer.check.enable' }
        ]
      })
    ).toEqual([false, false, false, false])

    const vtslsOpts = initOpts('vtsls')
    expect(vtslsOpts).toMatchObject({
      vtsls: { autoUseWorkspaceTsdk: false },
      typescript: { tsserver: { useSyntaxServer: 'always' } }
    })
    expect(
      isPlainObjectRecord(vtslsOpts.typescript) ? vtslsOpts.typescript.tsdk : undefined
    ).toBeUndefined()
    expect(
      await inst('basedpyright').serverChannel.sendRequest('workspace/configuration', {
        items: [{ section: 'python' }]
      })
    ).toEqual([{ analysis: { importStrategy: 'useBundled' } }])

    repoTrust = 'pre-trust'
    emitRepoStateWrite()
    await vi.waitFor(async () => {
      const snaps = (await supervisor.statusList({ worktree: '/repo' })).sessions
      expect(snaps.every((s) => s.trustedWorkspace)).toBe(true)
    })
    const promotedTs = harness.instances.findLast((i) => i.request.descriptor.id === 'vtsls')!
    expect(promotedTs.receivedNotifications.some((n) => n.method === 'textDocument/didOpen')).toBe(
      true
    )
    await disposeRuntimeLspSupervisor(runtime)
  })
})
