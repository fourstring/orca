import { runProcess, spawnProcess } from '@orca/process-host'
import type { PipedProcessSpawner } from '@orca/process-host/process-spec'
import { windowsSystem32Binary } from '@orca/process-host/windows-system-binary'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { overlayEnvironmentVariables } from '../../../../shared/shell/launch/environment-overlay'
import { assertRuntimeReadWslDistroRunning } from '../../integrations/git/runtime-wsl-background-read-gate'
import {
  isResolvedBinaryInsideUntrustedWorkspace,
  sanitizeUntrustedCandidateEnv
} from '../security/lsp-command-trust-boundary'
import {
  filterCandidatesForWorkspaceTrust,
  resolveNativeCandidateBinary,
  sanitizeCandidateArgs
} from './lsp-command-candidate-resolver'
import { notifyLspHostBinaryMiss, resolveLspHostEnvironment } from './lsp-host-shell-environment'
import {
  wrapSpawnedLspChild,
  type SpawnedLspProcessExit,
  type SpawnedLspServerProcess
} from './lsp-spawned-process-handle'
import { buildWslLspLaunchExecArgs, probeWslLspCommandCandidates } from './wsl-lsp-command-probe'
import { parseWslUncLocation, resolveWslLspBoundary } from './wsl-lsp-uri-translator'

export {
  filterCandidatesForWorkspaceTrust,
  resolveNativeCandidateBinary,
  sanitizeCandidateArgs,
  type SpawnedLspProcessExit,
  type SpawnedLspServerProcess
}

function sanitizeOptionalWslEnv(
  env: Readonly<Record<string, string>> | undefined,
  trusted: boolean,
  root: string,
  boundary: string | null
): Record<string, string> | undefined {
  if (!env || trusted) {
    return env ? { ...env } : undefined
  }
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(
    sanitizeUntrustedCandidateEnv(env, root, boundary, 'linux')
  )) {
    if (typeof val === 'string') {
      out[key] = val
    }
  }
  return out
}

export type LspSpawnRequest = {
  executionHostId: string
  projectRoot: string
  workspaceBoundary?: string | null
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
  resolveShellEnvironment?: () => Promise<NodeJS.ProcessEnv>
  spawnProcessImpl?: PipedProcessSpawner
  runProcessImpl?: typeof runProcess
  assertWslDistroRunning?: typeof assertRuntimeReadWslDistroRunning
  realpathImpl?: (targetPath: string) => Promise<string>
}

export class LspHostProcessSpawner implements LspProcessSpawner {
  private readonly hostPlatform: NodeJS.Platform
  private readonly explicitHostEnv?: NodeJS.ProcessEnv
  private readonly resolveShellEnvironment?: () => Promise<NodeJS.ProcessEnv>
  private readonly spawnProcessImpl: PipedProcessSpawner
  private readonly runProcessImpl: typeof runProcess
  private readonly assertWslDistroRunning: typeof assertRuntimeReadWslDistroRunning
  private readonly realpathImpl?: (targetPath: string) => Promise<string>

  constructor(options: LspHostProcessSpawnerOptions = {}) {
    this.hostPlatform = options.hostPlatform ?? process.platform
    this.explicitHostEnv = options.hostEnv
    this.resolveShellEnvironment = options.resolveShellEnvironment
    this.spawnProcessImpl = options.spawnProcessImpl ?? spawnProcess
    this.runProcessImpl = options.runProcessImpl ?? runProcess
    this.assertWslDistroRunning =
      options.assertWslDistroRunning ?? assertRuntimeReadWslDistroRunning
    this.realpathImpl = options.realpathImpl
  }

  async spawnServerProcess(request: LspSpawnRequest): Promise<SpawnedLspServerProcess> {
    const candidates = filterCandidatesForWorkspaceTrust(
      request.descriptor,
      request.trustedWorkspace,
      request.projectRoot,
      request.workspaceBoundary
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
      const winHostEnv = this.explicitHostEnv ?? process.env
      await this.assertWslDistroRunning(
        { worktree: { path: request.projectRoot }, executionHostId: LOCAL_EXECUTION_HOST_ID },
        wslBoundary.distro
      )
      const linuxWorkspaceBoundary = request.workspaceBoundary
        ? (parseWslUncLocation(request.workspaceBoundary)?.linuxPath ?? null)
        : null
      const probed = await probeWslLspCommandCandidates({
        distro: wslBoundary.distro,
        linuxProjectRoot: wslBoundary.linuxProjectRoot,
        linuxWorkspaceBoundary,
        trustedWorkspace: request.trustedWorkspace,
        candidates,
        runProcessImpl: this.runProcessImpl,
        hostEnv: winHostEnv,
        signal: request.signal
      })
      if (!probed) {
        const tried = candidates.map((c) => c.command).join(', ')
        throw new Error(
          `LSP server "${request.descriptor.displayName}" not found in WSL "${wslBoundary.distro}" (tried: ${tried})`
        )
      }
      const sanitizedGuestPath = request.trustedWorkspace
        ? probed.guestPathEnv
        : (sanitizeUntrustedCandidateEnv(
            { PATH: probed.guestPathEnv },
            wslBoundary.linuxProjectRoot,
            linuxWorkspaceBoundary,
            'linux'
          ).PATH ?? '')
      const resolvedArgs = sanitizeCandidateArgs(probed.candidate, request.descriptor, request)
      const wslExecArgs = buildWslLspLaunchExecArgs({
        distro: wslBoundary.distro,
        linuxProjectRoot: wslBoundary.linuxProjectRoot,
        resolvedBinary: probed.resolvedBinary,
        candidateArgs: resolvedArgs,
        candidateEnv: sanitizeOptionalWslEnv(
          probed.candidate.env,
          request.trustedWorkspace,
          wslBoundary.linuxProjectRoot,
          linuxWorkspaceBoundary
        ),
        extraEnv: sanitizeOptionalWslEnv(
          request.extraEnv,
          request.trustedWorkspace,
          wslBoundary.linuxProjectRoot,
          linuxWorkspaceBoundary
        ),
        guestPathEnv: sanitizedGuestPath
      })
      const child = this.spawnProcessImpl({
        program: windowsSystem32Binary('wsl.exe', winHostEnv),
        args: wslExecArgs,
        env: winHostEnv,
        stdio: ['pipe', 'pipe', 'pipe']
      })
      return wrapSpawnedLspChild({
        child,
        resolvedCommand: probed.resolvedBinary,
        resolvedArgs,
        candidate: probed.candidate,
        wslDistro: wslBoundary.distro,
        uriTranslator: wslBoundary.translator
      })
    }

    const startedAt = Date.now()
    const baseHostEnv = await resolveLspHostEnvironment({
      hostEnv: this.explicitHostEnv,
      hostPlatform: this.hostPlatform,
      resolveShellEnvironment: this.resolveShellEnvironment
    })

    for (const candidate of candidates) {
      const rawEnv = overlayEnvironmentVariables<string | undefined>(
        overlayEnvironmentVariables<string | undefined>(
          baseHostEnv,
          candidate.env,
          this.hostPlatform
        ),
        request.extraEnv,
        this.hostPlatform
      )
      const mergedEnv = request.trustedWorkspace
        ? rawEnv
        : sanitizeUntrustedCandidateEnv(
            rawEnv,
            request.projectRoot,
            request.workspaceBoundary,
            this.hostPlatform
          )
      const resolvedBinary = await resolveNativeCandidateBinary(
        candidate.command,
        request.projectRoot,
        mergedEnv,
        this.hostPlatform
      )
      if (!resolvedBinary) {
        continue
      }
      if (
        !request.trustedWorkspace &&
        (await isResolvedBinaryInsideUntrustedWorkspace({
          resolvedBinary,
          projectRoot: request.projectRoot,
          workspaceBoundary: request.workspaceBoundary,
          realpathFn: this.realpathImpl
        }))
      ) {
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
      return wrapSpawnedLspChild({
        child,
        resolvedCommand: resolvedBinary,
        resolvedArgs,
        candidate,
        wslDistro: null,
        uriTranslator: null
      })
    }

    notifyLspHostBinaryMiss(startedAt, {
      hostEnv: this.explicitHostEnv,
      resolveShellEnvironment: this.resolveShellEnvironment
    })
    const tried = candidates.map((c) => c.command).join(', ')
    throw new Error(
      `LSP server "${request.descriptor.displayName}" executable not found (tried: ${tried})`
    )
  }
}
