import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type { WslLspUriTranslator } from '../process-launch/wsl-lsp-uri-translator'
import {
  applyPythonInterpreterToConfig,
  probePythonInterpreter
} from '../toolchain-discovery/python-interpreter-probe'
import {
  applyVtslsTsdkToConfig,
  probeWorkspaceTypeScriptTsdk
} from '../toolchain-discovery/typescript-tsdk-probe'
import type { LspManagedSessionConfig } from './lsp-session-pool-types'

export type ProbedLspSessionToolchain = {
  readonly kind: 'vtsls-tsdk' | 'python-interpreter'
  readonly hostPath: string
  readonly activeToolchainLabel: string
}

export type ResolvedLspSessionToolchain = ProbedLspSessionToolchain & {
  readonly wirePath: string
}

export async function probeSessionToolchain(
  config: LspManagedSessionConfig,
  signal?: AbortSignal
): Promise<ProbedLspSessionToolchain | null> {
  if (config.descriptor.id === 'vtsls') {
    if (!config.trustedWorkspace) {
      return null
    }
    const effectiveTsdkProbeFs =
      config.tsdkProbeFs ??
      (config.probeFs
        ? {
            isFile: (filePath: string) => config.probeFs!.exists(filePath),
            readFile: () => Promise.reject(new Error('package.json read unavailable on probeFs'))
          }
        : undefined)
    const probed = await probeWorkspaceTypeScriptTsdk({
      projectRoot: config.projectRoot,
      workspaceBoundary: config.workspaceBoundary,
      trustedWorkspace: config.trustedWorkspace,
      probeFs: effectiveTsdkProbeFs
    })
    return probed
      ? {
          kind: 'vtsls-tsdk',
          hostPath: probed.tsdkPath,
          activeToolchainLabel: probed.activeToolchainLabel
        }
      : null
  }

  if (config.descriptor.id === 'basedpyright') {
    const probed = await probePythonInterpreter({
      projectRoot: config.projectRoot,
      workspaceBoundary: config.workspaceBoundary,
      trustedWorkspace: config.trustedWorkspace,
      signal,
      ...config.pythonProbeDeps
    })
    return probed
      ? {
          kind: 'python-interpreter',
          hostPath: probed.pythonPath,
          activeToolchainLabel: probed.activeToolchainLabel
        }
      : null
  }

  return null
}

export function bindSessionToolchainForProcess(
  probed: ProbedLspSessionToolchain | null,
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
