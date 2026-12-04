import os from 'node:os'
import path from 'node:path'
import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type { Repo } from '../../../../shared/repository/repo-types'
import type { RuntimeLspSupervisorOwner } from '../runtime-lsp-supervisor-registry'
import type { LspWorkspaceTrustStoreView } from './lsp-workspace-trust-policy'
import { TS_DESCRIPTOR } from '../session-pool/lsp-session-test-harness'

export const NOOP_PROBE_FS = { exists: async () => false, readDirNames: async () => [] }

export function resolveSafeSystemTempParent(): string {
  const raw = os.tmpdir()
  if (!raw.toLowerCase().includes('appdata\\roaming\\orca')) {
    return raw
  }
  return process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp') : '/tmp'
}

export function makeTestProjectGroup(id: string, parentPath: string) {
  return {
    id,
    name: id,
    parentPath,
    parentGroupId: null,
    createdFrom: 'manual' as const,
    tabOrder: 0,
    isCollapsed: false,
    color: null,
    createdAt: 1,
    updatedAt: 1
  }
}

export function makeTestRepo(
  id: string,
  repoPath: string,
  trust?: Repo['agentWorkspaceTrust']
): Repo {
  return {
    id,
    path: repoPath,
    displayName: id,
    badgeColor: '#000',
    addedAt: 1,
    ...(trust ? { agentWorkspaceTrust: trust } : {})
  }
}

export function createFakeTrustRuntimeOwner(params: { getRepos: () => readonly Repo[] }): {
  runtime: RuntimeLspSupervisorOwner
  emitRepoStateWrite: () => void
} {
  const listeners: (() => void)[] = []
  const store: LspWorkspaceTrustStoreView = {
    getSettings: () => ({
      agentWorkspaceTrustEnabled: true,
      workspaceDir: '/ws',
      nestWorkspaces: true
    }),
    getRepos: () => [...params.getRepos()],
    onStateWritten: (cb) => {
      listeners.push(() => cb(['repos']))
      return () => {}
    }
  }
  return {
    runtime: {
      resolveRuntimeFileTarget: () => Promise.reject(new Error('unused')),
      requireStore: () => store
    },
    emitRepoStateWrite: () => listeners.forEach((fn) => fn())
  }
}

export const UNTRUSTED_TEST_DESCRIPTORS: {
  clangd: LspServerDescriptor
  rust: LspServerDescriptor
  vtsls: LspServerDescriptor
  py: LspServerDescriptor
} = {
  clangd: {
    id: 'clangd',
    displayName: 'clangd',
    languageIds: ['cpp'],
    rootMarkers: [],
    singleFileSupport: true,
    diffSnapshotStrategy: 'shadow-sibling',
    commandCandidates: [
      { command: 'clangd', args: ['--query-driver=**', '--query-driver', '/bin/*', '--tidy'] }
    ]
  },
  rust: {
    id: 'rust-analyzer',
    displayName: 'rust-analyzer',
    languageIds: ['rust'],
    rootMarkers: ['Cargo.toml'],
    singleFileSupport: false,
    diffSnapshotStrategy: 'hunk-mapped',
    commandCandidates: [{ command: 'rust-analyzer' }],
    initializationOptions: {
      cargo: { buildScripts: { enable: true } },
      procMacro: { enable: true },
      rustc: { source: 'discover' }
    }
  },
  vtsls: {
    ...TS_DESCRIPTOR,
    initializationOptions: {
      vtsls: { autoUseWorkspaceTsdk: true },
      typescript: { tsdk: '/repo/node_modules/typescript/lib' }
    }
  },
  py: {
    id: 'basedpyright',
    displayName: 'basedpyright',
    languageIds: ['python'],
    rootMarkers: [],
    singleFileSupport: true,
    diffSnapshotStrategy: 'shadow-sibling',
    commandCandidates: [{ command: 'basedpyright-langserver', args: ['--stdio'] }],
    defaultSettings: { python: { pythonPath: '/repo/.venv/bin/python' } }
  }
}
