import type { Readable, Writable } from 'node:stream'
import { runProcess, spawnProcess } from '@orca/process-host'
import type { PipedProcessSpawner } from '@orca/process-host/process-spec'
import { forceTerminateProcessTree } from '@orca/process-host/process-tree-termination'
import { windowsSystem32Binary } from '@orca/process-host/windows-system-binary'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type {
  LspCommandCandidate,
  LspServerDescriptor
} from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { assertRuntimeReadWslDistroRunning } from '../../integrations/git/runtime-wsl-background-read-gate'
import {
  filterCandidatesForWorkspaceTrust,
  resolveNativeCandidateBinary,
  sanitizeCandidateArgs
} from './lsp-command-candidate-resolver'
import { buildWslLspLaunchExecArgs, probeWslLspCommandCandidates } from './wsl-lsp-command-probe'
import { resolveWslLspBoundary, type WslLspUriTranslator } from './wsl-lsp-uri-translator'

export { filterCandidatesForWorkspaceTrust, resolveNativeCandidateBinary, sanitizeCandidateArgs }

const MAX_STDERR_TAIL_BYTES = 8_192

export type SpawnedLspProcessExit = {
  code: number | null
  signal: NodeJS.Signals | null
  stderrTail: string
  spawnError?: Error
}

export type SpawnedLspServerProcess = {
  readonly pid: number | undefined
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable | null
  readonly resolvedCommand: string
  readonly resolvedArgs: readonly string[]
  readonly candidate: LspCommandCandidate
  readonly wslDistro: string | null
  readonly uriTranslator: WslLspUriTranslator | null
  readonly exited: Promise<SpawnedLspProcessExit>
  kill(): Promise<void>
}

export type LspSpawnRequest = {
  executionHostId: string
  projectRoot: string
  descriptor: LspServerDescriptor
  trustedWorkspace: boolean
  disallowedArgs?: readonly string[]
  extraArgs?: readonly string[]
  extraEnv?: Readonly<Record<string, string>>
  signal?: AbortSignal
}

export type LspProcessSpawner = {
  spawnServerProcess(request: LspSpawnRequest): Promise<SpawnedLspServerProcess>
}

export type LspHostProcessSpawnerOptions = {
  hostPlatform?: NodeJS.Platform
  hostEnv?: NodeJS.ProcessEnv
  spawnProcessImpl?: PipedProcessSpawner
  runProcessImpl?: typeof runProcess
  assertWslDistroRunning?: typeof assertRuntimeReadWslDistroRunning
}

export class LspHostProcessSpawner implements LspProcessSpawner {
  private readonly hostPlatform: NodeJS.Platform
  private readonly hostEnv: NodeJS.ProcessEnv
  private readonly spawnProcessImpl: PipedProcessSpawner
  private readonly runProcessImpl: typeof runProcess
  private readonly assertWslDistroRunning: typeof assertRuntimeReadWslDistroRunning

  constructor(options: LspHostProcessSpawnerOptions = {}) {
    this.hostPlatform = options.hostPlatform ?? process.platform
    this.hostEnv = options.hostEnv ?? process.env
    this.spawnProcessImpl = options.spawnProcessImpl ?? spawnProcess
    this.runProcessImpl = options.runProcessImpl ?? runProcess
    this.assertWslDistroRunning =
      options.assertWslDistroRunning ?? assertRuntimeReadWslDistroRunning
  }

  async spawnServerProcess(request: LspSpawnRequest): Promise<SpawnedLspServerProcess> {
    const candidates = filterCandidatesForWorkspaceTrust(
      request.descriptor,
      request.trustedWorkspace
    )
    if (candidates.length === 0) {
      throw new Error(
        `No eligible command candidates for LSP server "${request.descriptor.displayName}" (trusted=${String(request.trustedWorkspace)})`
      )
    }

    const wslBoundary = resolveWslLspBoundary({
      executionHostId: request.executionHostId,
      projectRoot: request.projectRoot,
      hostPlatform: this.hostPlatform
    })

    if (wslBoundary) {
      await this.assertWslDistroRunning(
        { worktree: { path: request.projectRoot }, executionHostId: LOCAL_EXECUTION_HOST_ID },
        wslBoundary.distro
      )
      const probed = await probeWslLspCommandCandidates({
        distro: wslBoundary.distro,
        linuxProjectRoot: wslBoundary.linuxProjectRoot,
        candidates,
        runProcessImpl: this.runProcessImpl,
        hostEnv: this.hostEnv,
        signal: request.signal
      })
      if (!probed) {
        const tried = candidates.map((c) => c.command).join(', ')
        throw new Error(
          `LSP server "${request.descriptor.displayName}" not found in WSL "${wslBoundary.distro}" (tried: ${tried})`
        )
      }
      const resolvedArgs = sanitizeCandidateArgs(probed.candidate, request.descriptor, request)
      const wslExecArgs = buildWslLspLaunchExecArgs({
        distro: wslBoundary.distro,
        linuxProjectRoot: wslBoundary.linuxProjectRoot,
        resolvedBinary: probed.resolvedBinary,
        candidateArgs: resolvedArgs,
        candidateEnv: probed.candidate.env,
        extraEnv: request.extraEnv,
        guestPathEnv: probed.guestPathEnv
      })
      const child = this.spawnProcessImpl({
        program: windowsSystem32Binary('wsl.exe', this.hostEnv),
        args: wslExecArgs,
        env: this.hostEnv,
        stdio: ['pipe', 'pipe', 'pipe']
      })
      return wrapSpawnedChild({
        child,
        resolvedCommand: probed.resolvedBinary,
        resolvedArgs,
        candidate: probed.candidate,
        wslDistro: wslBoundary.distro,
        uriTranslator: wslBoundary.translator
      })
    }

    for (const candidate of candidates) {
      const mergedEnv: NodeJS.ProcessEnv = {
        ...this.hostEnv,
        ...candidate.env,
        ...request.extraEnv
      }
      const resolvedBinary = await resolveNativeCandidateBinary(
        candidate.command,
        request.projectRoot,
        mergedEnv,
        this.hostPlatform
      )
      if (!resolvedBinary) {
        continue
      }
      const resolvedArgs = sanitizeCandidateArgs(candidate, request.descriptor, request)
      const child = this.spawnProcessImpl({
        program: resolvedBinary,
        args: resolvedArgs,
        cwd: request.projectRoot,
        env: mergedEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: this.hostPlatform !== 'win32'
      })
      return wrapSpawnedChild({
        child,
        resolvedCommand: resolvedBinary,
        resolvedArgs,
        candidate,
        wslDistro: null,
        uriTranslator: null
      })
    }

    const tried = candidates.map((c) => c.command).join(', ')
    throw new Error(
      `LSP server "${request.descriptor.displayName}" executable not found (tried: ${tried})`
    )
  }
}

function wrapSpawnedChild(params: {
  child: ReturnType<PipedProcessSpawner>
  resolvedCommand: string
  resolvedArgs: readonly string[]
  candidate: LspCommandCandidate
  wslDistro: string | null
  uriTranslator: WslLspUriTranslator | null
}): SpawnedLspServerProcess {
  const { child } = params
  const { stdin, stdout, stderr } = child
  if (!stdin || !stdout) {
    throw new Error('Spawned LSP process is missing piped stdin/stdout streams')
  }
  stdin.on('error', () => {})
  stdout.on('error', () => {})
  stderr?.on('error', () => {})

  let stderrTail = ''
  stderr?.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    stderrTail = (stderrTail + text).slice(-MAX_STDERR_TAIL_BYTES)
  })

  const exited = new Promise<SpawnedLspProcessExit>((resolve) => {
    let settled = false
    const finish = (outcome: SpawnedLspProcessExit): void => {
      if (!settled) {
        settled = true
        resolve(outcome)
      }
    }
    child.once('error', (error) =>
      finish({ code: null, signal: null, stderrTail, spawnError: error })
    )
    child.once('close', (code, signal) => finish({ code, signal, stderrTail }))
  })

  return {
    get pid() {
      return child.pid
    },
    stdin,
    stdout,
    stderr: stderr ?? null,
    resolvedCommand: params.resolvedCommand,
    resolvedArgs: params.resolvedArgs,
    candidate: params.candidate,
    wslDistro: params.wslDistro,
    uriTranslator: params.uriTranslator,
    exited,
    kill: async () => {
      await forceTerminateProcessTree(child).catch(() => false)
      try {
        child.kill('SIGKILL')
      } catch {
        /* already exited */
      }
    }
  }
}
