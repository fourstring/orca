import { PassThrough } from 'node:stream'
import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { ContentLengthJsonRpcChannel } from '../jsonrpc-framing/content-length-jsonrpc-channel'
import type {
  LspProcessSpawner,
  LspSpawnRequest,
  SpawnedLspProcessExit,
  SpawnedLspServerProcess
} from '../process-launch/lsp-host-process-spawner'
import { createWslLspUriTranslator } from '../process-launch/wsl-lsp-uri-translator'

export type FakeServerInstance = {
  readonly id: number
  readonly request: LspSpawnRequest
  readonly serverChannel: ContentLengthJsonRpcChannel
  readonly receivedNotifications: { method: string; params: unknown }[]
  readonly receivedRequests: { method: string; params: unknown }[]
  killCalled: boolean
  ignoreExitNotification: boolean
  ignoreShutdownRequest: boolean
  crash(code?: number, stderrTail?: string): void
}

export type InMemoryLspHarnessOptions = {
  useWslTranslatorForDistro?: string
  beforeSpawn?: (request: LspSpawnRequest) => Promise<void> | void
  onInitialize?: (instance: FakeServerInstance, params: unknown) => unknown
}

export const TS_DESCRIPTOR: LspServerDescriptor = {
  id: 'vtsls',
  displayName: 'TypeScript (vtsls)',
  languageIds: ['typescript', 'typescriptreact'],
  rootMarkers: ['tsconfig.json', 'package.json'],
  singleFileSupport: true,
  diffSnapshotStrategy: 'shadow-sibling',
  heavyweight: true,
  commandCandidates: [{ command: 'vtsls', args: ['--stdio'] }],
  defaultSettings: {
    typescript: { inlayHints: { parameterNames: { enabled: 'all' } } }
  }
}

export const PY_PRIMARY_DESCRIPTOR: LspServerDescriptor = {
  id: 'basedpyright',
  displayName: 'BasedPyright',
  languageIds: ['python'],
  rootMarkers: ['pyproject.toml'],
  singleFileSupport: true,
  diffSnapshotStrategy: 'shadow-sibling',
  companionRole: 'primary',
  heavyweight: true,
  commandCandidates: [{ command: 'basedpyright-langserver', args: ['--stdio'] }]
}

export const PY_COMPANION_DESCRIPTOR: LspServerDescriptor = {
  id: 'ruff',
  displayName: 'Ruff',
  languageIds: ['python'],
  rootMarkers: ['pyproject.toml'],
  singleFileSupport: true,
  diffSnapshotStrategy: 'shadow-sibling',
  companionRole: 'companion',
  heavyweight: false,
  commandCandidates: [{ command: 'ruff', args: ['server'] }]
}

export function createInMemoryLspHarness(options?: InMemoryLspHarnessOptions) {
  const instances: FakeServerInstance[] = []
  let nextPid = 1000
  let customRequestHandler:
    | ((instance: FakeServerInstance, method: string, params: unknown) => unknown)
    | null = null

  const spawner: LspProcessSpawner = {
    async spawnServerProcess(request: LspSpawnRequest): Promise<SpawnedLspServerProcess> {
      if (options?.beforeSpawn) {
        await options.beforeSpawn(request)
      }
      const id = ++nextPid
      const clientToServer = new PassThrough()
      const serverToClient = new PassThrough()
      const stderr = new PassThrough()

      let resolveExit!: (exit: SpawnedLspProcessExit) => void
      let exitedSettled = false
      const exited = new Promise<SpawnedLspProcessExit>((resolve) => {
        resolveExit = (outcome) => {
          if (!exitedSettled) {
            exitedSettled = true
            resolve(outcome)
          }
        }
      })

      const serverChannel = new ContentLengthJsonRpcChannel({
        readable: clientToServer,
        writable: serverToClient
      })

      const instance: FakeServerInstance = {
        id,
        request,
        serverChannel,
        receivedNotifications: [],
        receivedRequests: [],
        killCalled: false,
        ignoreExitNotification: false,
        ignoreShutdownRequest: false,
        crash(code = 1, stderrTail = 'panic in fake lsp') {
          serverChannel.dispose()
          clientToServer.end()
          serverToClient.end()
          resolveExit({ code, signal: null, stderrTail })
        }
      }

      serverChannel.onRequest(async (method, params) => {
        instance.receivedRequests.push({ method, params })
        if (method === 'initialize') {
          if (options?.onInitialize) {
            return options.onInitialize(instance, params)
          }
          return {
            capabilities: {
              textDocumentSync: 2,
              hoverProvider: true,
              definitionProvider: true
            }
          }
        }
        if (method === 'shutdown') {
          if (instance.ignoreShutdownRequest) {
            return new Promise<never>(() => {})
          }
          return null
        }
        if (customRequestHandler) {
          return customRequestHandler(instance, method, params)
        }
        return { echoedMethod: method, echoedParams: params }
      })

      serverChannel.onNotification((method, params) => {
        instance.receivedNotifications.push({ method, params })
        if (method === 'exit' && !instance.ignoreExitNotification) {
          serverChannel.dispose()
          clientToServer.end()
          serverToClient.end()
          resolveExit({ code: 0, signal: null, stderrTail: '' })
        }
      })

      instances.push(instance)

      const distro = options?.useWslTranslatorForDistro ?? null
      const uriTranslator = distro
        ? createWslLspUriTranslator({
            distro,
            authority: 'wsl.localhost',
            hostWorkspaceRoot: request.projectRoot
          })
        : null

      return {
        pid: id,
        stdin: clientToServer,
        stdout: serverToClient,
        stderr,
        resolvedCommand: `/usr/bin/${request.descriptor.id}`,
        resolvedArgs: ['--stdio'],
        candidate: request.descriptor.commandCandidates[0],
        wslDistro: distro,
        uriTranslator,
        exited,
        async kill() {
          instance.killCalled = true
          serverChannel.dispose()
          clientToServer.destroy()
          serverToClient.destroy()
          resolveExit({ code: null, signal: 'SIGKILL', stderrTail: '' })
        }
      }
    }
  }

  return {
    spawner,
    instances,
    setRequestHandler(
      handler: (instance: FakeServerInstance, method: string, params: unknown) => unknown
    ) {
      customRequestHandler = handler
    }
  }
}
