import { stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runProcess } from '@orca/process-host'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { normalizeHostFilesystemPath } from '../descriptor-registry/lsp-project-root-resolver'
import { resolveNativeCandidateBinary } from '../process-launch/lsp-command-candidate-resolver'
import { resolveLspHostEnvironment } from '../process-launch/lsp-host-shell-environment'
import { resolveWslLspBoundary } from '../process-launch/wsl-lsp-uri-translator'
import {
  isPathOrRelativeInsideWorkspace,
  isResolvedBinaryInsideUntrustedWorkspace,
  sanitizeUntrustedCandidateEnv
} from '../security/lsp-command-trust-boundary'

const DEFAULT_RUST_PROBE_TIMEOUT_MS = 5_000
const RUST_INSTALL_COMMAND = 'rustup component add rust-analyzer rust-src'

export type RustSysrootProbeFs = {
  isDirectory(dirPath: string): Promise<boolean>
  isFile(filePath: string): Promise<boolean>
}

export type RustToolchainProbeResult = {
  resolvedBinary: string | null
  sysrootPath: string | null
  rustSrcPath: string | null
  toolchainName: string | null
  extraEnv: Readonly<Record<string, string>>
  activeToolchainLabel?: string
  activeToolchainPath?: string
  missingRustAnalyzerGuidance?: string
  missingRustSrcGuidance?: string
}

export type ProbeRustToolchainParams = {
  projectRoot: string
  workspaceBoundary?: string | null
  executionHostId?: string
  trustedWorkspace: boolean
  hostPlatform?: NodeJS.Platform
  hostEnv?: NodeJS.ProcessEnv
  resolveShellEnvironment?: () => Promise<NodeJS.ProcessEnv>
  timeoutMs?: number
  signal?: AbortSignal
  runProcessImpl?: typeof runProcess
  probeFs?: RustSysrootProbeFs
  resolveToolBinary?: (toolName: 'rustup' | 'rustc') => Promise<string | null>
  realpathImpl?: (targetPath: string) => Promise<string>
}

const defaultRustProbeFs: RustSysrootProbeFs = {
  async isDirectory(dirPath: string): Promise<boolean> {
    try {
      return (await stat(dirPath)).isDirectory()
    } catch {
      return false
    }
  },
  async isFile(filePath: string): Promise<boolean> {
    try {
      return (await stat(filePath)).isFile()
    } catch {
      return false
    }
  }
}

export function formatRustAnalyzerMissingGuidance(detail?: string): string {
  const suffix = detail?.trim() ? ` (${detail.trim()})` : ''
  return `rust-analyzer is not available on this host${suffix}. Install it with: ${RUST_INSTALL_COMMAND}`
}

export function isRustAnalyzerMissingOutput(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('unknown binary') ||
    lower.includes('executable not found') ||
    lower.includes('not installed') ||
    (lower.includes('rust-analyzer') && lower.includes('component'))
  )
}

function buildProbeEnv(
  rawEnv: NodeJS.ProcessEnv,
  projectRoot: string,
  workspaceBoundary: string | null | undefined,
  trustedWorkspace: boolean,
  platform: NodeJS.Platform
): NodeJS.ProcessEnv {
  if (trustedWorkspace) {
    return { ...rawEnv }
  }
  const sanitized = sanitizeUntrustedCandidateEnv(rawEnv, projectRoot, workspaceBoundary, platform)
  // Block untrusted RUSTUP_TOOLCHAIN overrides that point inside the repo.
  if (
    typeof sanitized.RUSTUP_TOOLCHAIN === 'string' &&
    isPathOrRelativeInsideWorkspace(sanitized.RUSTUP_TOOLCHAIN, projectRoot, workspaceBoundary)
  ) {
    delete sanitized.RUSTUP_TOOLCHAIN
  }
  return sanitized
}

function extractToolchainName(sysrootPath: string, pathApi: typeof path.posix): string | null {
  const base = pathApi.basename(sysrootPath.replace(/[\\/]+$/, ''))
  return !base || base === 'usr' || base === 'local' ? null : base
}

async function runBoundedTool(
  runProcessImpl: typeof runProcess,
  program: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const result = await runProcessImpl({ program, args, cwd, env, timeoutMs, signal })
    return {
      ok: result.code === 0 && !result.timedOut,
      stdout: result.stdout.trim(),
      stderr: result.stderr.trim()
    }
  } catch {
    return { ok: false, stdout: '', stderr: '' }
  }
}

export async function probeRustToolchain(
  params: ProbeRustToolchainParams
): Promise<RustToolchainProbeResult> {
  const platform = params.hostPlatform ?? process.platform
  const normalizedRoot = normalizeHostFilesystemPath(params.projectRoot)
  if (
    resolveWslLspBoundary({
      executionHostId: params.executionHostId ?? LOCAL_EXECUTION_HOST_ID,
      projectRoot: normalizedRoot,
      hostPlatform: platform
    })
  ) {
    return {
      resolvedBinary: null,
      sysrootPath: null,
      rustSrcPath: null,
      toolchainName: null,
      extraEnv: {}
    }
  }

  const runProcessImpl = params.runProcessImpl ?? runProcess
  const probeFs = params.probeFs ?? defaultRustProbeFs
  const timeoutMs = params.timeoutMs ?? DEFAULT_RUST_PROBE_TIMEOUT_MS
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const baseHostEnv = await resolveLspHostEnvironment({
    hostEnv: params.hostEnv,
    hostPlatform: platform,
    resolveShellEnvironment: params.resolveShellEnvironment
  })
  const probeEnv = buildProbeEnv(
    baseHostEnv,
    normalizedRoot,
    params.workspaceBoundary,
    params.trustedWorkspace,
    platform
  )
  // Never run rustup/rustc in an untrusted repo cwd where rust-toolchain.toml path= could execute repo binaries.
  const probeCwd = params.trustedWorkspace ? normalizedRoot : os.tmpdir()

  const resolveTool = async (toolName: 'rustup' | 'rustc'): Promise<string | null> => {
    const bin = params.resolveToolBinary
      ? await params.resolveToolBinary(toolName)
      : await resolveNativeCandidateBinary(toolName, probeCwd, probeEnv, platform)
    if (!bin) {
      return null
    }
    if (
      !params.trustedWorkspace &&
      (await isResolvedBinaryInsideUntrustedWorkspace({
        resolvedBinary: bin,
        projectRoot: normalizedRoot,
        workspaceBoundary: params.workspaceBoundary,
        realpathFn: params.realpathImpl
      }))
    ) {
      return null
    }
    return bin
  }

  const [rustupBin, rustcBin] = await Promise.all([resolveTool('rustup'), resolveTool('rustc')])
  const [whichOut, sysrootOut] = await Promise.all([
    rustupBin
      ? runBoundedTool(
          runProcessImpl,
          rustupBin,
          ['which', 'rust-analyzer'],
          probeCwd,
          probeEnv,
          timeoutMs,
          params.signal
        )
      : Promise.resolve(null),
    rustcBin
      ? runBoundedTool(
          runProcessImpl,
          rustcBin,
          ['--print', 'sysroot'],
          probeCwd,
          probeEnv,
          timeoutMs,
          params.signal
        )
      : Promise.resolve(null)
  ])

  let resolvedBinary: string | null = null
  let missingRustAnalyzerGuidance: string | undefined
  if (whichOut?.ok && whichOut.stdout) {
    const candidatePath = whichOut.stdout.split(/\r?\n/)[0]?.trim() ?? ''
    if (candidatePath) {
      const blocked =
        !params.trustedWorkspace &&
        (await isResolvedBinaryInsideUntrustedWorkspace({
          resolvedBinary: candidatePath,
          projectRoot: normalizedRoot,
          workspaceBoundary: params.workspaceBoundary,
          realpathFn: params.realpathImpl
        }))
      if (!blocked && (await probeFs.isFile(candidatePath))) {
        resolvedBinary = candidatePath
      }
    }
  } else if (whichOut && !whichOut.ok && isRustAnalyzerMissingOutput(whichOut.stderr)) {
    missingRustAnalyzerGuidance = formatRustAnalyzerMissingGuidance(whichOut.stderr)
  }

  let sysrootPath: string | null = null
  let rustSrcPath: string | null = null
  let toolchainName: string | null = null
  let missingRustSrcGuidance: string | undefined
  if (sysrootOut?.ok && sysrootOut.stdout) {
    const rawSysroot = sysrootOut.stdout.split(/\r?\n/)[0]?.trim() ?? ''
    const blocked =
      !params.trustedWorkspace &&
      isPathOrRelativeInsideWorkspace(rawSysroot, normalizedRoot, params.workspaceBoundary)
    if (rawSysroot && !blocked) {
      sysrootPath = rawSysroot
      toolchainName = extractToolchainName(rawSysroot, pathApi)
      const candidateSrc = pathApi.join(rawSysroot, 'lib', 'rustlib', 'src', 'rust', 'library')
      if (await probeFs.isDirectory(candidateSrc)) {
        rustSrcPath = candidateSrc
      } else {
        missingRustSrcGuidance = `Rust standard library sources not found at ${candidateSrc}. Install with: ${RUST_INSTALL_COMMAND}`
      }
    }
  }

  const extraEnv: Record<string, string> = {}
  if (rustSrcPath) {
    extraEnv.RUST_SRC_PATH = rustSrcPath
  }
  if (!params.trustedWorkspace && platform === 'win32') {
    extraEnv.NoDefaultCurrentDirectoryInExePath = '1'
  }

  const activeToolchainLabel = toolchainName ? `Rust (${toolchainName})` : undefined
  const activeToolchainPath = resolvedBinary ?? sysrootPath ?? undefined
  return {
    resolvedBinary,
    sysrootPath,
    rustSrcPath,
    toolchainName,
    extraEnv,
    ...(activeToolchainLabel ? { activeToolchainLabel } : {}),
    ...(activeToolchainPath ? { activeToolchainPath } : {}),
    ...(missingRustAnalyzerGuidance ? { missingRustAnalyzerGuidance } : {}),
    ...(missingRustSrcGuidance ? { missingRustSrcGuidance } : {})
  }
}
