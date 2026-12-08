import { access, constants as fsConstants, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runProcess } from '@orca/process-host'
import {
  comparablePathKey,
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import { resolveLspHostEnvironment } from '../process-launch/lsp-host-shell-environment'
import { parseWslUncLocation } from '../process-launch/wsl-lsp-uri-translator'
import {
  applyPythonInterpreterToConfig,
  firstExecutable,
  getEnvValueCaseInsensitive,
  isAllowedInTrustScope,
  probePoetryExecutable,
  probePyenvInterpreter,
  probeSystemPython
} from './python-external-env-probes'

export { applyPythonInterpreterToConfig }

const WORKSPACE_VENV_DIRS = ['.venv', 'venv', '.env'] as const
const DEFAULT_POETRY_TIMEOUT_MS = 3_000

export type PythonInterpreterSource =
  | 'workspace-venv'
  | 'pixi'
  | 'virtual-env'
  | 'poetry'
  | 'conda'
  | 'pyenv'
  | 'system'

export type PythonInterpreterProbeFs = {
  isExecutable(filePath: string): Promise<boolean>
  isFile(filePath: string): Promise<boolean>
  readFile(filePath: string): Promise<string>
}

export type PythonInterpreterProbeDeps = {
  probeFs?: PythonInterpreterProbeFs
  runProcessImpl?: typeof runProcess
  env?: NodeJS.ProcessEnv
  resolveShellEnvironment?: () => Promise<NodeJS.ProcessEnv>
  platform?: NodeJS.Platform
  homeDir?: string
  poetryTimeoutMs?: number
}

export type PythonInterpreterProbeResult = {
  pythonPath: string
  source: PythonInterpreterSource
  activeToolchainLabel: string
}

function createDefaultProbeFs(isWindowsHost: boolean): PythonInterpreterProbeFs {
  return {
    async isExecutable(filePath: string): Promise<boolean> {
      try {
        const stats = await stat(filePath)
        if (!stats.isFile()) {
          return false
        }
        if (!isWindowsHost) {
          await access(filePath, fsConstants.X_OK)
        }
        return true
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
    },
    readFile(filePath: string): Promise<string> {
      return readFile(filePath, 'utf8')
    }
  }
}

function collectProbeRoots(projectRoot: string, workspaceBoundary?: string | null): string[] {
  const roots: string[] = []
  const seen = new Set<string>()
  for (const rawRoot of [projectRoot, workspaceBoundary]) {
    const trimmed = rawRoot?.trim()
    if (!trimmed) {
      continue
    }
    const normalized = normalizeHostFilesystemPath(trimmed)
    const key = comparablePathKey(normalized)
    if (!seen.has(key)) {
      seen.add(key)
      roots.push(normalized)
    }
  }
  return roots
}

function venvPythonCandidates(
  envDir: string,
  pathApi: typeof path.posix | typeof path.win32,
  windowsLayout: boolean
): string[] {
  return windowsLayout
    ? [pathApi.join(envDir, 'Scripts', 'python.exe')]
    : [pathApi.join(envDir, 'bin', 'python'), pathApi.join(envDir, 'bin', 'python3')]
}

function resolveLayout(root: string, platform: NodeJS.Platform) {
  return {
    pathApi: isWindowsStylePath(root) ? path.win32 : path.posix,
    windowsLayout:
      parseWslUncLocation(root) === null && (isWindowsStylePath(root) || platform === 'win32')
  }
}

async function probeWorkspaceEnvironments(
  roots: readonly string[],
  platform: NodeJS.Platform,
  probeFs: PythonInterpreterProbeFs
): Promise<PythonInterpreterProbeResult | null> {
  for (const root of roots) {
    const { pathApi, windowsLayout } = resolveLayout(root, platform)
    for (const dirName of WORKSPACE_VENV_DIRS) {
      const hit = await firstExecutable(
        venvPythonCandidates(pathApi.join(root, dirName), pathApi, windowsLayout),
        probeFs
      )
      if (hit) {
        return {
          pythonPath: hit,
          source: 'workspace-venv',
          activeToolchainLabel: `Python (${dirName})`
        }
      }
    }
  }
  for (const root of roots) {
    const { pathApi, windowsLayout } = resolveLayout(root, platform)
    const pixiEnv = pathApi.join(root, '.pixi', 'envs', 'default')
    const pixiCandidates = windowsLayout
      ? [pathApi.join(pixiEnv, 'python.exe'), pathApi.join(pixiEnv, 'Scripts', 'python.exe')]
      : venvPythonCandidates(pixiEnv, pathApi, false)
    const hit = await firstExecutable(pixiCandidates, probeFs)
    if (hit) {
      return { pythonPath: hit, source: 'pixi', activeToolchainLabel: 'Python (pixi)' }
    }
  }
  return null
}

export async function probePythonInterpreter(
  params: {
    projectRoot: string
    workspaceBoundary?: string | null
    trustedWorkspace: boolean
    signal?: AbortSignal
  } & PythonInterpreterProbeDeps
): Promise<PythonInterpreterProbeResult | null> {
  const platform = params.platform ?? process.platform
  const probeFs = params.probeFs ?? createDefaultProbeFs(platform === 'win32')
  const roots = collectProbeRoots(params.projectRoot, params.workspaceBoundary)
  const isWslRoot = parseWslUncLocation(params.projectRoot) !== null
  const isWindowsTarget =
    !isWslRoot && (isWindowsStylePath(params.projectRoot) || platform === 'win32')
  const targetPathApi = isWindowsTarget ? path.win32 : path.posix

  // 1-2. Workspace virtualenvs and Pixi environments require workspace trust.
  if (params.trustedWorkspace) {
    const workspaceHit = await probeWorkspaceEnvironments(roots, platform, probeFs)
    if (workspaceHit) {
      return workspaceHit
    }
  }

  // Never leak Windows host env paths into a WSL Linux language server.
  if (isWslRoot && platform === 'win32') {
    return null
  }

  const env = await resolveLspHostEnvironment({
    hostEnv: params.env,
    hostPlatform: platform,
    resolveShellEnvironment: params.resolveShellEnvironment
  })

  // 3a. Active VIRTUAL_ENV (uv / virtualenv / poetry shell).
  const virtualEnv = getEnvValueCaseInsensitive(env, 'VIRTUAL_ENV')
  if (
    virtualEnv &&
    isAllowedInTrustScope(
      virtualEnv,
      params.trustedWorkspace,
      params.projectRoot,
      params.workspaceBoundary
    )
  ) {
    const hit = await firstExecutable(
      venvPythonCandidates(virtualEnv, targetPathApi, isWindowsTarget),
      probeFs
    )
    if (hit) {
      const labelName = targetPathApi.basename(virtualEnv) || 'venv'
      return {
        pythonPath: hit,
        source: 'virtual-env',
        activeToolchainLabel: `Python (${labelName})`
      }
    }
  }

  // 3b. Poetry virtualenv discovery (trusted workspaces with poetry.lock only).
  if (params.trustedWorkspace) {
    const poetry = await probePoetryExecutable({
      roots,
      env,
      probeFs,
      runProcessImpl: params.runProcessImpl ?? runProcess,
      timeoutMs: params.poetryTimeoutMs ?? DEFAULT_POETRY_TIMEOUT_MS,
      signal: params.signal
    })
    if (poetry) {
      return poetry
    }
  }

  // 4. Active CONDA_PREFIX environment.
  const condaPrefix = getEnvValueCaseInsensitive(env, 'CONDA_PREFIX')
  if (
    condaPrefix &&
    isAllowedInTrustScope(
      condaPrefix,
      params.trustedWorkspace,
      params.projectRoot,
      params.workspaceBoundary
    )
  ) {
    const condaCandidates = isWindowsTarget
      ? [targetPathApi.join(condaPrefix, 'python.exe')]
      : [
          targetPathApi.join(condaPrefix, 'bin', 'python'),
          targetPathApi.join(condaPrefix, 'bin', 'python3')
        ]
    const hit = await firstExecutable(condaCandidates, probeFs)
    if (hit) {
      const condaName =
        getEnvValueCaseInsensitive(env, 'CONDA_DEFAULT_ENV') || targetPathApi.basename(condaPrefix)
      return {
        pythonPath: hit,
        source: 'conda',
        activeToolchainLabel: condaName ? `Python (conda: ${condaName})` : 'Python (conda)'
      }
    }
  }

  // 5. pyenv (.python-version + shims fallback).
  const homeDir =
    params.homeDir ??
    (getEnvValueCaseInsensitive(env, 'HOME') ||
      getEnvValueCaseInsensitive(env, 'USERPROFILE') ||
      os.homedir())
  const pyenv = await probePyenvInterpreter({
    roots,
    env,
    homeDir,
    pathApi: targetPathApi,
    isWindowsTarget,
    trustedWorkspace: params.trustedWorkspace,
    projectRoot: params.projectRoot,
    workspaceBoundary: params.workspaceBoundary,
    probeFs
  })
  if (pyenv) {
    return pyenv
  }

  // 6. Host system python3 / py.exe / python.
  return probeSystemPython({
    env,
    pathApi: targetPathApi,
    isWindowsTarget,
    trustedWorkspace: params.trustedWorkspace,
    projectRoot: params.projectRoot,
    workspaceBoundary: params.workspaceBoundary,
    probeFs
  })
}
