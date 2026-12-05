import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type { LspProjectRootProbeFs } from '../descriptor-registry/lsp-descriptor-registry'
import type { WslLspUriTranslator } from '../process-launch/wsl-lsp-uri-translator'
import {
  locateClangdCompileCommands,
  type ClangdCompileCommandsProbeFs
} from './clangd-compile-commands-locator'
import {
  applyPythonInterpreterToConfig,
  probePythonInterpreter,
  type PythonInterpreterProbeDeps
} from './python-interpreter-probe'
import {
  formatRustAnalyzerMissingGuidance,
  isRustAnalyzerMissingOutput,
  probeRustToolchain,
  type ProbeRustToolchainParams,
  type RustToolchainProbeResult
} from './rust-sysroot-probe'
import {
  applyVtslsTsdkToConfig,
  buildTypeScriptNativeLspCandidates,
  probeWorkspaceTypeScriptToolchain,
  type TypeScriptTsdkProbeFs
} from './typescript-tsdk-probe'

export type RustToolchainProbeFn = (
  params: ProbeRustToolchainParams
) => Promise<RustToolchainProbeResult>

export type ProbedLspSessionToolchain = {
  readonly kind: 'vtsls-tsdk' | 'python-interpreter'
  readonly hostPath: string
  readonly activeToolchainLabel: string
}

export type ResolvedLspSessionToolchain = ProbedLspSessionToolchain & {
  readonly wirePath: string
}

export type PreparedLspToolchainLaunch = {
  descriptor: LspServerDescriptor
  extraArgs?: readonly string[]
  extraEnv?: Readonly<Record<string, string>>
  activeToolchainLabel?: string
  activeToolchainPath?: string
  sessionToolchain?: ProbedLspSessionToolchain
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
  pythonProbeDeps?: PythonInterpreterProbeDeps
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
    const tsProbe = await probeWorkspaceTypeScriptToolchain({
      projectRoot: params.projectRoot,
      workspaceBoundary: params.workspaceBoundary,
      trustedWorkspace: params.trustedWorkspace,
      probeFs: effectiveTsdkProbeFs
    })
    if (!tsProbe) {
      return { descriptor }
    }
    if (tsProbe.kind === 'ts-native-lsp') {
      if ((descriptor.source ?? 'builtin') !== 'builtin') {
        return { descriptor }
      }
      const nativeCandidates = buildTypeScriptNativeLspCandidates({
        projectRoot: params.projectRoot,
        tscEntryPath: tsProbe.tscEntryPath,
        binTscPath: tsProbe.binTscPath
      })
      return {
        descriptor: {
          ...descriptor,
          commandCandidates: [...nativeCandidates, ...descriptor.commandCandidates]
        },
        activeToolchainLabel: tsProbe.activeToolchainLabel,
        activeToolchainPath: tsProbe.tscEntryPath
      }
    }
    return {
      descriptor,
      activeToolchainLabel: tsProbe.activeToolchainLabel,
      activeToolchainPath: tsProbe.tsdkPath,
      sessionToolchain: {
        kind: 'vtsls-tsdk',
        hostPath: tsProbe.tsdkPath,
        activeToolchainLabel: tsProbe.activeToolchainLabel
      }
    }
  }

  if (descriptor.id === 'basedpyright') {
    const pyProbe = await probePythonInterpreter({
      projectRoot: params.projectRoot,
      workspaceBoundary: params.workspaceBoundary,
      trustedWorkspace: params.trustedWorkspace,
      signal: params.signal,
      ...params.pythonProbeDeps
    })
    if (!pyProbe) {
      return { descriptor }
    }
    return {
      descriptor,
      activeToolchainLabel: pyProbe.activeToolchainLabel,
      activeToolchainPath: pyProbe.pythonPath,
      sessionToolchain: {
        kind: 'python-interpreter',
        hostPath: pyProbe.pythonPath,
        activeToolchainLabel: pyProbe.activeToolchainLabel
      }
    }
  }

  return { descriptor }
}

export function bindSessionToolchainForProcess(
  probed: ProbedLspSessionToolchain | undefined,
  translator: WslLspUriTranslator | null
): ResolvedLspSessionToolchain | null {
  if (!probed) {
    return null
  }
  return {
    ...probed,
    wirePath: translator ? translator.hostPathToGuestPath(probed.hostPath) : probed.hostPath
  }
}

export function applySessionToolchainToConfig(params: {
  base: Readonly<Record<string, unknown>> | undefined
  descriptor: LspServerDescriptor
  trustedWorkspace: boolean
  toolchain: ResolvedLspSessionToolchain | null | undefined
}): Readonly<Record<string, unknown>> | undefined {
  const { base, descriptor, trustedWorkspace, toolchain } = params
  if (!toolchain) {
    return base
  }
  if (toolchain.kind === 'vtsls-tsdk' && trustedWorkspace && descriptor.id === 'vtsls') {
    return applyVtslsTsdkToConfig(base, toolchain.wirePath)
  }
  if (toolchain.kind === 'python-interpreter' && descriptor.id === 'basedpyright') {
    return applyPythonInterpreterToConfig(base, toolchain.wirePath, descriptor.defaultSettings)
  }
  return base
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
