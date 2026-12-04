import { describe, expect, it } from 'vitest'
import type { Repo } from '../../../../shared/repository/repo-types'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import { createInMemoryLspHarness, TS_DESCRIPTOR } from '../session-pool/lsp-session-test-harness'
import {
  LspWorkspaceTrustPolicy,
  type LspTrustResolvedWorktreeItem,
  type LspWorkspaceTrustStoreView
} from './lsp-workspace-trust-policy'
import { makeTestRepo } from './lsp-workspace-trust-test-fixtures'

describe('LspWorkspaceTrust nested repo floors, stable session boundaries & worktree invalidation', () => {
  it('keeps spawn count at 1 across alternating workspaceBoundary callers and serves createIfMissing=false (B7)', async () => {
    const store: LspWorkspaceTrustStoreView = {
      getSettings: () => ({ agentWorkspaceTrustEnabled: true }),
      getRepos: () => [
        makeTestRepo('r-outer', '/a', 'agent-asks'),
        makeTestRepo('r-inner', '/a/proj', 'pre-trust')
      ]
    }
    const policy = new LspWorkspaceTrustPolicy({ getStore: () => store, homePaths: ['/home/dev'] })
    const probeFs = {
      exists: async (p: string) => p === '/a/proj/tsconfig.json',
      readDirNames: async () => []
    }

    const forwardHarness = createInMemoryLspHarness()
    const forwardSup = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: forwardHarness.spawner,
      probeFs
    })
    forwardSup.setWorkspaceTrustEvaluator(policy.createEvaluator())
    const c1 = await forwardSup.ensureSession({
      filePath: '/a/proj/x.ts',
      languageId: 'typescript'
    })
    for (let i = 0; i < 3; i += 1) {
      const ci = await forwardSup.ensureSession({
        worktree: '/a',
        filePath: '/a/proj/x.ts',
        languageId: 'typescript'
      })
      expect(ci.sessions[0]).toMatchObject({ projectRoot: '/a/proj', trustedWorkspace: true })
    }
    expect(c1.sessions[0]).toMatchObject({ projectRoot: '/a/proj', trustedWorkspace: true })
    expect(forwardHarness.instances).toHaveLength(1)
    const saveRes = await forwardSup.syncDocument({
      worktree: '/a',
      filePath: '/a/proj/x.ts',
      documentUri: 'file:///a/proj/x.ts',
      languageId: 'typescript',
      syncKind: 'save'
    })
    expect(saveRes.syncedSessions).toHaveLength(1)
    await forwardSup.dispose()

    const reverseHarness = createInMemoryLspHarness()
    const reverseSup = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: reverseHarness.spawner,
      probeFs
    })
    reverseSup.setWorkspaceTrustEvaluator(policy.createEvaluator())
    const r1 = await reverseSup.ensureSession({
      worktree: '/a',
      filePath: '/a/proj/x.ts',
      languageId: 'typescript'
    })
    for (const worktree of [undefined, '/a/proj', undefined]) {
      const ri = await reverseSup.ensureSession({
        ...(worktree ? { worktree } : {}),
        filePath: '/a/proj/x.ts',
        languageId: 'typescript'
      })
      expect(ri.sessions[0]).toMatchObject({ projectRoot: '/a/proj', trustedWorkspace: false })
    }
    expect(r1.sessions[0]).toMatchObject({ projectRoot: '/a/proj', trustedWorkspace: false })
    expect(reverseHarness.instances).toHaveLength(1)
    const closeRes = await reverseSup.syncDocument({
      filePath: '/a/proj/x.ts',
      documentUri: 'file:///a/proj/x.ts',
      languageId: 'typescript',
      syncKind: 'close'
    })
    expect(closeRes.syncedSessions).toHaveLength(1)
    await reverseSup.dispose()
  })

  it('persists untrusted nested repo restrictions across subsequent resolves until the nested repo becomes trusted (M5)', async () => {
    let nestedTrust: Repo['agentWorkspaceTrust'] = 'agent-asks'
    const store: LspWorkspaceTrustStoreView = {
      getSettings: () => ({ agentWorkspaceTrustEnabled: true }),
      getRepos: () => [
        makeTestRepo('r-a', '/a', 'pre-trust'),
        makeTestRepo('r-b', '/a/b', nestedTrust)
      ]
    }
    const policy = new LspWorkspaceTrustPolicy({ getStore: () => store, homePaths: ['/home/dev'] })
    const probeFs = {
      exists: async (p: string) => p === '/a/tsconfig.json',
      readDirNames: async () => []
    }
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs
    })
    supervisor.setWorkspaceTrustEvaluator(policy.createEvaluator())

    for (const filePath of ['/a/b/x.ts', '/a/b/x.ts', '/a/main.ts', '/a/b/x.ts']) {
      const res = await supervisor.ensureSession({ filePath, languageId: 'typescript' })
      expect(res.sessions[0]).toMatchObject({ projectRoot: '/a', trustedWorkspace: false })
    }
    expect(harness.instances).toHaveLength(1)

    nestedTrust = 'pre-trust'
    policy.invalidateAll()
    const promoted = await supervisor.ensureSession({
      filePath: '/a/b/x.ts',
      languageId: 'typescript'
    })
    expect(promoted.sessions[0]).toMatchObject({ projectRoot: '/a', trustedWorkspace: true })
    expect(harness.instances).toHaveLength(2)

    nestedTrust = 'agent-asks'
    policy.invalidateAll()
    const downgraded = await supervisor.ensureSession({
      worktree: '/a',
      filePath: '/a/b/x.ts',
      languageId: 'typescript'
    })
    expect(downgraded.sessions[0]).toMatchObject({ projectRoot: '/a', trustedWorkspace: false })
    expect(harness.instances).toHaveLength(3)
    await supervisor.dispose()
  })

  it('invalidates cached negative verdicts on recordKnownWorktree and clears inflight promises on invalidateAll', async () => {
    let repoTrust: Repo['agentWorkspaceTrust'] = 'pre-trust'
    let worktreeNotifications = 0
    let resolveAsyncList!: (items: readonly LspTrustResolvedWorktreeItem[]) => void
    let listCalls = 0
    const store: LspWorkspaceTrustStoreView = {
      getSettings: () => ({ agentWorkspaceTrustEnabled: true }),
      getRepos: () => [makeTestRepo('r-wt', '/repos/main', repoTrust)]
    }
    const policy = new LspWorkspaceTrustPolicy({
      getStore: () => store,
      homePaths: ['/home/dev'],
      ttlMs: 30_000,
      onWorktreeRecorded: () => {
        worktreeNotifications += 1
      },
      listResolvedWorktrees: () => {
        listCalls += 1
        if (listCalls === 1) {
          return new Promise((resolve) => {
            resolveAsyncList = resolve
          })
        }
        return Promise.resolve([{ repoId: 'r-wt', path: '/wt/async-1', hostId: 'local' }])
      }
    })

    const syncPolicy = new LspWorkspaceTrustPolicy({
      getStore: () => store,
      homePaths: ['/home/dev'],
      ttlMs: 30_000,
      onWorktreeRecorded: () => {
        worktreeNotifications += 1
      }
    })
    expect(
      syncPolicy.evaluate({ executionHostId: 'local', projectRoot: '/wt/feat-2' })
    ).toMatchObject({ trusted: false })
    expect(
      syncPolicy.recordKnownWorktree({
        executionHostId: 'local',
        repoId: 'r-wt',
        path: '/wt/feat-2'
      })
    ).toBe(true)
    expect(worktreeNotifications).toBe(1)
    expect(syncPolicy.evaluate({ executionHostId: 'local', projectRoot: '/wt/feat-2' })).toEqual({
      trusted: true
    })

    repoTrust = 'agent-asks'
    const firstInflight = policy.evaluate({
      executionHostId: 'local',
      projectRoot: '/wt/async-1'
    })
    repoTrust = 'pre-trust'
    policy.invalidateAll()
    const secondAfterInvalidate = await policy.evaluate({
      executionHostId: 'local',
      projectRoot: '/wt/async-1'
    })
    expect(listCalls).toBe(2)
    expect(secondAfterInvalidate).toEqual({ trusted: true })
    resolveAsyncList([])
    await firstInflight
    expect(policy.peekCached('local', '/wt/async-1')).toEqual({ trusted: true })
  })

  it('prefix-matches floatingTerminalTrustedCwds across subdirectories with 1 trusted spawn while demoting nested untrusted repos (M6)', async () => {
    const store: LspWorkspaceTrustStoreView = {
      getSettings: () => ({
        agentWorkspaceTrustEnabled: true,
        floatingTerminalTrustedCwds: ['/proj', '/home/dev']
      }),
      getRepos: () => [makeTestRepo('r-nested-untrusted', '/proj/sub', 'agent-asks')]
    }
    const policy = new LspWorkspaceTrustPolicy({ getStore: () => store, homePaths: ['/home/dev'] })
    expect(
      policy.evaluate({ executionHostId: 'local', projectRoot: '/home/dev/sub' })
    ).toMatchObject({
      trusted: false
    })
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: {
        exists: async (p: string) => p === '/proj/tsconfig.json',
        readDirNames: async () => []
      }
    })
    supervisor.setWorkspaceTrustEvaluator(policy.createEvaluator())

    for (const filePath of ['/proj/a.ts', '/proj/src/b.ts', '/proj/src/deep/d.ts', '/proj/a.ts']) {
      const res = await supervisor.ensureSession({ filePath, languageId: 'typescript' })
      expect(res.sessions[0]).toMatchObject({ projectRoot: '/proj', trustedWorkspace: true })
    }
    expect(harness.instances).toHaveLength(1)

    const demoted = await supervisor.ensureSession({
      filePath: '/proj/sub/c.ts',
      languageId: 'typescript'
    })
    expect(demoted.sessions[0]).toMatchObject({ projectRoot: '/proj', trustedWorkspace: false })
    expect(harness.instances).toHaveLength(2)

    const afterDemote = await supervisor.ensureSession({
      filePath: '/proj/a.ts',
      languageId: 'typescript'
    })
    expect(afterDemote.sessions[0]).toMatchObject({ projectRoot: '/proj', trustedWorkspace: false })
    expect(harness.instances).toHaveLength(2)
    await supervisor.dispose()
  })
})
