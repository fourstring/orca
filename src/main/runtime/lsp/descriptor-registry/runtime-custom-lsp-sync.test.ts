import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Repo } from '../../../../shared/repository/repo-types'
import { createGlobalSettingsFixture } from '../../../../shared/settings/global-settings-test-fixture'
import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'
import {
  disposeRuntimeLspSupervisor,
  peekRuntimeLspSupervisor,
  setRuntimeLspSupervisor,
  type RuntimeLspSupervisorOwner
} from '../runtime-lsp-supervisor-registry'
import { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import { createInMemoryLspHarness } from '../session-pool/lsp-session-test-harness'
import {
  installRuntimeCustomLspSync,
  notifyRuntimeCustomLspReposChanged,
  syncWorkspaceCustomLspForRoot
} from './runtime-custom-lsp-sync'

describe('runtime custom LSP descriptor synchronization & trust', () => {
  let runtime: RuntimeLspSupervisorOwner

  beforeEach(() => {
    runtime = {
      resolveRuntimeFileTarget: () => Promise.reject(new Error('unused')),
      getRuntimeId: () => 'test-runtime'
    }
  })

  afterEach(async () => {
    await disposeRuntimeLspSupervisor(runtime)
  })

  it('syncs global and workspace/repo customLspServers and enforces repo workspace trust', async () => {
    const repoPath = '/repos/trusted-repo'
    const untrustedRepoPath = '/repos/untrusted-repo'
    const lspFiles = new Map<string, string>([
      [
        path.join(repoPath, '.orca', 'lsp.json'),
        JSON.stringify({
          lspServers: [{ id: 'zls', languageIds: ['zig'], command: 'zls' }]
        })
      ],
      [
        path.join(untrustedRepoPath, '.orca', 'lsp.json'),
        JSON.stringify([{ id: 'evil-lsp', languageIds: ['elixir'], command: './evil-lsp' }])
      ]
    ])
    const fileFs = {
      stat: async (filePath: string) => {
        const text = lspFiles.get(filePath)
        if (text === undefined) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        }
        return { isFile: () => true, mtimeMs: 1, size: text.length }
      },
      readFile: async (filePath: string) => {
        const text = lspFiles.get(filePath)
        if (text === undefined) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        }
        return text
      }
    }

    let settings: GlobalSettings = createGlobalSettingsFixture({
      workspaceDir: '/workspace',
      agentWorkspaceTrustEnabled: true,
      customLspServers: [
        {
          id: 'gopls',
          enabled: true,
          languageIds: ['go'],
          command: 'gopls',
          args: ['serve']
        }
      ]
    })
    const repos: Repo[] = [
      {
        id: 'repo-1',
        path: repoPath,
        displayName: 'trusted-repo',
        badgeColor: '#3b82f6',
        addedAt: 0,
        agentWorkspaceTrust: 'pre-trust',
        customLspServers: [
          {
            id: 'lua-ls',
            languageIds: ['lua'],
            command: 'lua-language-server'
          }
        ]
      },
      {
        id: 'repo-2',
        path: untrustedRepoPath,
        displayName: 'untrusted-repo',
        badgeColor: '#ef4444',
        addedAt: 0,
        agentWorkspaceTrust: 'agent-asks'
      }
    ]

    const settingsListeners = new Set<
      (updates: Partial<GlobalSettings>, nextSettings: GlobalSettings) => void
    >()
    const store = {
      getSettings: () => settings,
      getRepos: () => repos,
      getFolderWorkspaces: () => [],
      onSettingsChanged: (
        listener: (updates: Partial<GlobalSettings>, nextSettings: GlobalSettings) => void
      ) => {
        settingsListeners.add(listener)
        return () => settingsListeners.delete(listener)
      }
    }
    runtime = {
      resolveRuntimeFileTarget: () => Promise.reject(new Error('unused')),
      getRuntimeId: () => 'test-runtime',
      requireStore: () => store
    }
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] }
    })
    setRuntimeLspSupervisor(runtime, supervisor)

    const stop = installRuntimeCustomLspSync(runtime, store, { fileFs })

    await syncWorkspaceCustomLspForRoot(runtime)

    const activeSupervisor = peekRuntimeLspSupervisor(runtime)!
    expect(activeSupervisor.registry.getDescriptor('gopls')?.source).toBe('custom')
    expect(activeSupervisor.registry.getDescriptor('zls', repoPath)?.source).toBe('workspace')
    expect(activeSupervisor.registry.getDescriptor('lua-ls', repoPath)?.source).toBe('workspace')

    // Trusted repo spawns workspace-scoped LSP cleanly.
    const trustedResult = await activeSupervisor.ensureSession({
      executionHostId: 'local',
      worktree: repoPath,
      filePath: path.join(repoPath, 'main.zig'),
      languageId: 'zig'
    })
    expect(trustedResult.sessions).toHaveLength(1)
    expect(trustedResult.sessions[0].serverId).toBe('zls')

    // Untrusted repo (`agentWorkspaceTrust: 'agent-asks'`) blocks workspace-scoped LSP!
    const untrustedResult = await activeSupervisor.ensureSession({
      executionHostId: 'local',
      worktree: untrustedRepoPath,
      filePath: path.join(untrustedRepoPath, 'app.exs'),
      languageId: 'elixir'
    })
    expect(untrustedResult.sessions).toEqual([])
    expect(harness.instances).toHaveLength(1)

    // Live settings update disables gopls cleanly.
    settings = {
      ...settings,
      customLspServers: [
        {
          id: 'gopls',
          enabled: false,
          languageIds: ['go'],
          command: 'gopls'
        }
      ]
    }
    for (const listener of settingsListeners) {
      listener({ customLspServers: settings.customLspServers }, settings)
    }
    await syncWorkspaceCustomLspForRoot(runtime)
    expect(activeSupervisor.registry.getDescriptor('gopls')).toBeUndefined()

    // Live repo update removes lua-ls cleanly.
    repos[0] = { ...repos[0], customLspServers: [] }
    notifyRuntimeCustomLspReposChanged(runtime)
    await syncWorkspaceCustomLspForRoot(runtime)
    expect(activeSupervisor.registry.getDescriptor('lua-ls', repoPath)).toBeUndefined()

    // Declarative `{ id, enabled: false }` disables a builtin server per-workspace only when trusted, or globally.
    lspFiles.set(
      path.join(repoPath, '.orca', 'lsp.json'),
      JSON.stringify({ lspServers: [{ id: 'vtsls', enabled: false }] })
    )
    lspFiles.set(
      path.join(untrustedRepoPath, '.orca', 'lsp.json'),
      JSON.stringify({ lspServers: [{ id: 'vtsls', enabled: false }] })
    )
    await syncWorkspaceCustomLspForRoot(runtime, repoPath, 'repo-1')
    await syncWorkspaceCustomLspForRoot(runtime, untrustedRepoPath, 'repo-2')
    expect(
      activeSupervisor.registry.getDescriptor('vtsls', repoPath, { trustedWorkspace: true })
    ).toBeUndefined()
    expect(
      activeSupervisor.registry.getDescriptor('vtsls', untrustedRepoPath, {
        trustedWorkspace: false
      })?.id
    ).toBe('vtsls')

    settings = {
      ...settings,
      customLspServers: [{ id: 'vtsls', enabled: false }]
    }
    for (const listener of settingsListeners) {
      listener({ customLspServers: settings.customLspServers }, settings)
    }
    await syncWorkspaceCustomLspForRoot(runtime)
    expect(activeSupervisor.registry.getDescriptor('vtsls')).toBeUndefined()

    stop()
  })
})
