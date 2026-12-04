import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type { LspProjectRootProbeFs } from '../descriptor-registry/lsp-descriptor-registry'
import {
  locateClangdCompileCommands,
  type ClangdCompileCommandsProbeFs
} from './clangd-compile-commands-locator'
import {
  formatRustAnalyzerMissingGuidance,
  isRustAnalyzerMissingOutput,
  probeRustToolchain,
  type ProbeRustToolchainParams,
  type RustToolchainProbeResult
} from './rust-sysroot-probe'
import { probeWorkspaceTypeScriptTsdk, type TypeScriptTsdkProbeFs } from './typescript-tsdk-probe'

export type RustToolchainProbeFn = (
  params: ProbeRustToolchainParams
) => Promise<RustToolchainProbeResult>

export type PreparedLspToolchainLaunch = {
  descriptor: LspServerDescriptor
  extraArgs?: readonly string[]
  extraEnv?: Readonly<Record<string, string>>
  activeToolchainLabel?: string
  activeToolchainPath?: string
  vtslsTsdkPath?: string
  missingBinaryGuidance?: string
}

function withPreferredToolchainBinary(
  descriptor: LspServerDescriptor,
  binaryPath: string
): LspServerDescriptor {
  const existingFirst = descriptor.commandCandidates[0]
  if (existingFirst && existingFirst.command === binaryPath) {
    return descriptor
  }
  return {
    ...descriptor,
    commandCandidates: [
      {
        command: binaryPath,
        args: existingFirst?.args ? [...existingFirst.args] : [],
        source: 'toolchain'
      },
      ...descriptor.commandCandidates.filter((candidate) => candidate.command !== binaryPath)
    ]
  }
}

export async function prepareLspToolchainLaunch(params: {
  descriptor: LspServerDescriptor
  executionHostId: string
  projectRoot: string
  workspaceBoundary?: string
  trustedWorkspace: boolean
  signal?: AbortSignal
  probeFs?: LspProjectRootProbeFs
  tsdkProbeFs?: TypeScriptTsdkProbeFs
  clangdProbeFs?: ClangdCompileCommandsProbeFs
  rustToolchainProbe?: RustToolchainProbeFn
}): Promise<PreparedLspToolchainLaunch> {
  const { descriptor } = params

  if (descriptor.id === 'clangd') {
    const located = await locateClangdCompileCommands({
      projectRoot: params.projectRoot,
      executionHostId: params.executionHostId,
      probeFs: params.clangdProbeFs
    })
    if (!located) {
      return { descriptor }
    }
    return {
      descriptor,
      extraArgs: [located.cliArg],
      activeToolchainLabel: located.activeToolchainLabel,
      activeToolchainPath: located.activeToolchainPath
    }
  }

  if (descriptor.id === 'rust-analyzer') {
    const runProbe = params.rustToolchainProbe ?? probeRustToolchain
    const probe = await runProbe({
      projectRoot: params.projectRoot,
      workspaceBoundary: params.workspaceBoundary,
      executionHostId: params.executionHostId,
      trustedWorkspace: params.trustedWorkspace,
      signal: params.signal
    })
    const effectiveDescriptor = probe.resolvedBinary
      ? withPreferredToolchainBinary(descriptor, probe.resolvedBinary)
      : descriptor
    const hasExtraEnv = Object.keys(probe.extraEnv).length > 0
    return {
      descriptor: effectiveDescriptor,
      ...(hasExtraEnv ? { extraEnv: probe.extraEnv } : {}),
      ...(probe.activeToolchainLabel ? { activeToolchainLabel: probe.activeToolchainLabel } : {}),
      ...(probe.activeToolchainPath ? { activeToolchainPath: probe.activeToolchainPath } : {}),
      ...(probe.missingRustAnalyzerGuidance
        ? { missingBinaryGuidance: probe.missingRustAnalyzerGuidance }
        : {})
    }
  }

  if (descriptor.id === 'vtsls' && params.trustedWorkspace) {
    const effectiveTsdkProbeFs =
      params.tsdkProbeFs ??
      (params.probeFs
        ? {
            isFile: (filePath: string) => params.probeFs!.exists(filePath),
            readFile: () => Promise.reject(new Error('package.json read unavailable on probeFs'))
          }
        : undefined)
    const tsdkProbe = await probeWorkspaceTypeScriptTsdk({
      projectRoot: params.projectRoot,
      workspaceBoundary: params.workspaceBoundary,
      trustedWorkspace: params.trustedWorkspace,
      probeFs: effectiveTsdkProbeFs
    })
    if (!tsdkProbe) {
      return { descriptor }
    }
    return {
      descriptor,
      vtslsTsdkPath: tsdkProbe.tsdkPath,
      activeToolchainLabel: tsdkProbe.activeToolchainLabel
    }
  }

  return { descriptor }
}

export function formatToolchainLaunchFailure(
  serverId: string,
  detail: string,
  missingBinaryGuidance?: string
): string {
  if (serverId !== 'rust-analyzer') {
    return detail
  }
  if (isRustAnalyzerMissingOutput(detail)) {
    return missingBinaryGuidance ?? formatRustAnalyzerMissingGuidance(detail)
  }
  return detail
}
