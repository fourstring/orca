import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { hostRouteKey, LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'
import { LspSessionStateStore } from '@/runtime/lsp/lsp-session-state-store'
import type { HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import type {
  LspRestartSessionParams,
  LspSessionStatusSnapshot
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import { EditorLspStatusIndicator, type LspStatusClient } from './EditorLspStatusIndicator'

function makeActiveEditorStore(file: OpenFile): Partial<AppState> {
  return {
    activeTabType: 'editor',
    activeWorktreeId: file.worktreeId,
    activeFileId: file.id,
    openFiles: [file]
  }
}

function makeSeededLspClient(
  sessions: readonly LspSessionStatusSnapshot[],
  onRestart?: (params: LspRestartSessionParams) => Promise<LspSessionStatusSnapshot[]>,
  route: HostRoute = LOCAL_LSP_HOST_ROUTE
): LspStatusClient {
  const store = new LspSessionStateStore()
  const hostKey = hostRouteKey(route)
  store.upsertSessions(hostKey, sessions)
  return {
    getSessionsForScope: (scope) => store.getSessionsForScope(scope),
    subscribeSessions: (listener) => store.subscribeSessions(listener),
    restartSession: async (restartRoute, params) => {
      const restartedSessions = onRestart ? await onRestart(params) : []
      store.upsertSessions(hostRouteKey(restartRoute), restartedSessions)
      return { restartedSessions }
    }
  }
}

function StatusBarPreviewShell({ client }: { client: LspStatusClient }): React.JSX.Element {
  return (
    <div className="flex h-6 w-full items-center justify-end border-t border-border bg-card px-3">
      <EditorLspStatusIndicator client={client} />
    </div>
  )
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms)
  })
}

async function waitForCondition(predicate: () => boolean, failureMessage: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (predicate()) {
      return
    }
    await waitMs(16)
  }
  throw new Error(failureMessage)
}

async function waitForSelector<T extends Element>(selector: string): Promise<T> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const found = document.querySelector<T>(selector)
    if (found) {
      return found
    }
    await waitMs(16)
  }
  throw new Error(`Timed out waiting for selector: ${selector}`)
}

const TS_FILE: OpenFile = {
  id: 'wt-ts::src/index.ts',
  filePath: '/workspace/ts-app/src/index.ts',
  relativePath: 'src/index.ts',
  worktreeId: 'wt-ts',
  language: 'typescript',
  isDirty: false,
  mode: 'edit'
}

const RUST_FILE: OpenFile = {
  id: 'wt-rust::src/lib.rs',
  filePath: '/workspace/rust-app/src/lib.rs',
  relativePath: 'src/lib.rs',
  worktreeId: 'wt-rust',
  language: 'rust',
  isDirty: false,
  mode: 'edit'
}

const PYTHON_FILE: OpenFile = {
  id: 'wt-py::app/main.py',
  filePath: '/workspace/py-app/app/main.py',
  relativePath: 'app/main.py',
  worktreeId: 'wt-py',
  language: 'python',
  isDirty: false,
  mode: 'edit'
}

const CPP_FILE: OpenFile = {
  id: 'wt-cpp::src/engine.cpp',
  filePath: '/workspace/cpp-app/src/engine.cpp',
  relativePath: 'src/engine.cpp',
  worktreeId: 'wt-cpp',
  language: 'cpp',
  isDirty: false,
  mode: 'edit'
}

let startingClient: LspStatusClient
export const starting = defineFixture({
  width: 320,
  store: makeActiveEditorStore(TS_FILE),
  setup: () => {
    startingClient = makeSeededLspClient([
      {
        sessionKey: 'local|/workspace/ts-app|vtsls',
        serverId: 'vtsls',
        displayName: 'vtsls',
        languageIds: ['typescript', 'typescriptreact'],
        state: 'starting',
        projectRoot: '/workspace/ts-app',
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        trustedWorkspace: true
      }
    ])
  },
  interact: async (frame) => {
    await waitForSelector('[data-lsp-status-trigger]')
    if (!frame.querySelector('[data-lsp-status-trigger]')) {
      throw new Error('Expected LSP status trigger inside fixture frame')
    }
  },
  render: () => <StatusBarPreviewShell client={startingClient} />
})

let indexingClient: LspStatusClient
export const indexingProgress = defineFixture({
  width: 320,
  store: makeActiveEditorStore(RUST_FILE),
  setup: () => {
    indexingClient = makeSeededLspClient([
      {
        sessionKey: 'local|/workspace/rust-app|rust-analyzer',
        serverId: 'rust-analyzer',
        displayName: 'rust-analyzer',
        languageIds: ['rust'],
        state: 'indexing',
        projectRoot: '/workspace/rust-app',
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        activeToolchainLabel: 'rustc 1.85.0 (stable)',
        activeToolchainPath: '/home/dev/.rustup/toolchains/stable-x86_64/bin/rust-analyzer',
        progress: {
          token: 'rustAnalyzer/Indexing',
          kind: 'report',
          title: 'Indexing',
          message: 'crate graph (42/62)',
          percentage: 68
        },
        trustedWorkspace: true
      }
    ])
  },
  interact: async () => {
    await waitForSelector('[data-lsp-status-trigger]')
  },
  render: () => <StatusBarPreviewShell client={indexingClient} />
})

let multiServerClient: LspStatusClient
export const readyMultiServerPopoverOpen = defineFixture({
  width: 420,
  store: makeActiveEditorStore(PYTHON_FILE),
  setup: () => {
    multiServerClient = makeSeededLspClient([
      {
        sessionKey: 'local|/workspace/py-app|basedpyright',
        serverId: 'basedpyright',
        displayName: 'basedpyright',
        languageIds: ['python'],
        state: 'ready',
        projectRoot: '/workspace/py-app',
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        activeToolchainLabel: 'Python 3.12 (.venv)',
        activeToolchainPath: '.venv/Scripts/python.exe',
        trustedWorkspace: true
      },
      {
        sessionKey: 'local|/workspace/py-app|ruff',
        serverId: 'ruff',
        displayName: 'ruff',
        languageIds: ['python'],
        state: 'ready',
        projectRoot: '/workspace/py-app',
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        activeToolchainLabel: 'Ruff 0.9.4',
        activeToolchainPath: '.venv/Scripts/ruff.exe',
        trustedWorkspace: true
      }
    ])
  },
  interact: async () => {
    const trigger = await waitForSelector<HTMLButtonElement>('[data-lsp-status-trigger]')
    trigger.click()
    await waitForSelector('[data-lsp-restart-all]')
  },
  render: () => <StatusBarPreviewShell client={multiServerClient} />
})

let errorClient: LspStatusClient
let errorRestartCalls = 0
export const errorWithRestartPopoverOpen = defineFixture({
  width: 420,
  store: makeActiveEditorStore(CPP_FILE),
  setup: () => {
    errorRestartCalls = 0
    errorClient = makeSeededLspClient(
      [
        {
          sessionKey: 'local|/workspace/cpp-app|clangd',
          serverId: 'clangd',
          displayName: 'clangd',
          languageIds: ['c', 'cpp'],
          state: 'error',
          projectRoot: '/workspace/cpp-app',
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          activeToolchainLabel: 'clangd 18.1.8',
          activeToolchainPath: '/workspace/cpp-app/build/compile_commands.json',
          errorMessage:
            'clangd exited with code 1: compilation database not found in /workspace/cpp-app/build',
          restartCount: 2,
          trustedWorkspace: true
        }
      ],
      async () => {
        errorRestartCalls += 1
        // Hold briefly past the 200ms pending-feedback threshold so the screenshot captures
        // both the error diagnostic and active "Restarting…" button state.
        await waitMs(1500)
        return []
      }
    )
  },
  interact: async () => {
    const trigger = await waitForSelector<HTMLButtonElement>('[data-lsp-status-trigger]')
    trigger.click()
    const restartButton = await waitForSelector<HTMLButtonElement>('[data-lsp-restart-all]')
    if (restartButton.disabled) {
      throw new Error('Expected Restart button to start enabled')
    }
    restartButton.click()
    if (errorRestartCalls !== 1) {
      throw new Error(`Expected restartSession to be called once, got ${errorRestartCalls}`)
    }
    await waitForCondition(
      () => restartButton.disabled,
      'Expected Restart button to disable immediately after click'
    )
    await waitForCondition(
      () => Boolean(restartButton.textContent?.includes('Restarting')),
      `Expected pending Restarting label, got "${restartButton.textContent}"`
    )
  },
  render: () => <StatusBarPreviewShell client={errorClient} />
})

let restrictedClient: LspStatusClient
export const restrictedModePopoverOpen = defineFixture({
  width: 420,
  store: makeActiveEditorStore(TS_FILE),
  setup: () => {
    restrictedClient = makeSeededLspClient([
      {
        sessionKey: 'local|/workspace/ts-app|vtsls',
        serverId: 'vtsls',
        displayName: 'vtsls',
        languageIds: ['typescript', 'typescriptreact'],
        state: 'ready',
        projectRoot: '/workspace/ts-app',
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        trustedWorkspace: false
      }
    ])
  },
  interact: async () => {
    const trigger = await waitForSelector<HTMLButtonElement>('[data-lsp-status-trigger]')
    trigger.click()
    await waitForSelector('[data-lsp-restart-all]')
  },
  render: () => <StatusBarPreviewShell client={restrictedClient} />
})

const REMOTE_ORCAD_ROUTE: HostRoute = {
  target: { kind: 'environment', environmentId: 'remote-linux' },
  at: LOCAL_EXECUTION_HOST_ID
}

const REMOTE_PYTHON_FILE: OpenFile = {
  id: 'repo-remote::/home/dev/service::app/server.py::owner::remote-linux',
  filePath: '/home/dev/service/app/server.py',
  relativePath: 'app/server.py',
  worktreeId: 'repo-remote::/home/dev/service',
  runtimeEnvironmentId: 'remote-linux',
  operationProvenance: {
    ownershipProjection: 'explicit',
    generation: {
      route: {
        executionHostId: 'runtime:remote-linux',
        runtimeEnvironmentId: 'remote-linux'
      },
      authority: {
        endpoint: { kind: 'environment', environmentId: 'remote-linux' },
        at: LOCAL_EXECUTION_HOST_ID
      },
      runtimeConnectionGeneration: 0,
      runtimePairingRevision: 1,
      runtimeSshGeneration: null,
      nestedSshGeneration: null,
      directSshGeneration: null
    }
  },
  language: 'python',
  isDirty: false,
  mode: 'edit'
}

let remoteHostClient: LspStatusClient
export const remoteHostReadyPopoverOpen = defineFixture({
  width: 420,
  store: makeActiveEditorStore(REMOTE_PYTHON_FILE),
  setup: () => {
    remoteHostClient = makeSeededLspClient(
      [
        {
          sessionKey: 'local|/home/dev/service|basedpyright',
          serverId: 'basedpyright',
          displayName: 'BasedPyright',
          languageIds: ['python'],
          state: 'ready',
          projectRoot: '/home/dev/service',
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          activeToolchainLabel: 'Python (.venv)',
          activeToolchainPath: '/home/dev/service/.venv/bin/python',
          trustedWorkspace: true
        }
      ],
      undefined,
      REMOTE_ORCAD_ROUTE
    )
  },
  interact: async () => {
    const trigger = await waitForSelector<HTMLButtonElement>('[data-lsp-status-trigger]')
    trigger.click()
    await waitForSelector('[data-lsp-restart-all]')
  },
  render: () => <StatusBarPreviewShell client={remoteHostClient} />
})
