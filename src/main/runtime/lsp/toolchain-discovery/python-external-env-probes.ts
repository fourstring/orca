import path from 'node:path'
import type { runProcess } from '@orca/process-host'
import {
  comparablePathKey,
  isWindowsStylePath
} from '../descriptor-registry/lsp-project-root-resolver'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import { isPathOrRelativeInsideWorkspace } from '../security/lsp-command-trust-boundary'
import type {
  PythonInterpreterProbeFs,
  PythonInterpreterProbeResult
} from './python-interpreter-probe'

const POSIX_SYSTEM_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'] as const
const SAFE_PYENV_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export function getEnvValueCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string {
  const lower = targetKey.toLowerCase()
  const key = Object.keys(env).find((name) => name.toLowerCase() === lower && env[name])
  return (key ? env[key] : '')?.trim() ?? ''
}

export function isAllowedInTrustScope(
  candidatePath: string,
  trustedWorkspace: boolean,
  projectRoot: string,
  workspaceBoundary?: string | null
): boolean {
  return (
    trustedWorkspace ||
    !isPathOrRelativeInsideWorkspace(candidatePath, projectRoot, workspaceBoundary)
  )
}

export async function firstExecutable(
  candidates: readonly string[],
  probeFs: PythonInterpreterProbeFs
): Promise<string | null> {
  for (const candidate of candidates) {
    if (await probeFs.isExecutable(candidate)) {
      return candidate
    }
  }
  return null
}

async function readSafePyenvVersion(
  roots: readonly string[],
  probeFs: PythonInterpreterProbeFs
): Promise<string | null> {
  for (const root of roots) {
    const pathApi = isWindowsStylePath(root) ? path.win32 : path.posix
    try {
      const content = await probeFs.readFile(pathApi.join(root, '.python-version'))
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) {
          continue
        }
        return SAFE_PYENV_VERSION.test(line) && !line.includes('..') ? line : null
      }
    } catch {
      continue
    }
  }
  return null
}

export async function probePoetryExecutable(params: {
  roots: readonly string[]
  env: NodeJS.ProcessEnv
  probeFs: PythonInterpreterProbeFs
  runProcessImpl: typeof runProcess
  timeoutMs: number
  signal?: AbortSignal
}): Promise<PythonInterpreterProbeResult | null> {
  let poetryRoot: string | null = null
  for (const root of params.roots) {
    const pathApi = isWindowsStylePath(root) ? path.win32 : path.posix
    if (await params.probeFs.isFile(pathApi.join(root, 'poetry.lock'))) {
      poetryRoot = root
      break
    }
  }
  if (!poetryRoot) {
    return null
  }
  try {
    const res = await params.runProcessImpl({
      program: 'poetry',
      args: ['env', 'info', '--executable'],
      cwd: poetryRoot,
      env: { ...params.env, NoDefaultCurrentDirectoryInExePath: '1' },
      timeoutMs: params.timeoutMs,
      signal: params.signal
    })
    if (res.code !== 0 || res.timedOut) {
      return null
    }
    const exePath = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0)
    if (exePath && (await params.probeFs.isExecutable(exePath))) {
      return { pythonPath: exePath, source: 'poetry', activeToolchainLabel: 'Python (poetry)' }
    }
  } catch {
    return null
  }
  return null
}

export async function probePyenvInterpreter(params: {
  roots: readonly string[]
  env: NodeJS.ProcessEnv
  homeDir: string
  pathApi: typeof path.posix | typeof path.win32
  isWindowsTarget: boolean
  trustedWorkspace: boolean
  projectRoot: string
  workspaceBoundary?: string | null
  probeFs: PythonInterpreterProbeFs
}): Promise<PythonInterpreterProbeResult | null> {
  const pyenvRoot =
    getEnvValueCaseInsensitive(params.env, 'PYENV_ROOT') ||
    (params.homeDir ? params.pathApi.join(params.homeDir, '.pyenv') : '')
  if (
    !pyenvRoot ||
    !isAllowedInTrustScope(
      pyenvRoot,
      params.trustedWorkspace,
      params.projectRoot,
      params.workspaceBoundary
    )
  ) {
    return null
  }
  const version = await readSafePyenvVersion(params.roots, params.probeFs)
  if (version) {
    const versionCandidates = params.isWindowsTarget
      ? [
          params.pathApi.join(pyenvRoot, 'pyenv-win', 'versions', version, 'python.exe'),
          params.pathApi.join(pyenvRoot, 'versions', version, 'python.exe')
        ]
      : [
          params.pathApi.join(pyenvRoot, 'versions', version, 'bin', 'python'),
          params.pathApi.join(pyenvRoot, 'versions', version, 'bin', 'python3')
        ]
    const matched = await firstExecutable(versionCandidates, params.probeFs)
    if (matched) {
      return {
        pythonPath: matched,
        source: 'pyenv',
        activeToolchainLabel: `Python (pyenv ${version})`
      }
    }
  }
  const shimCandidates = params.isWindowsTarget
    ? [
        params.pathApi.join(pyenvRoot, 'pyenv-win', 'shims', 'python.exe'),
        params.pathApi.join(pyenvRoot, 'shims', 'python.exe')
      ]
    : [
        params.pathApi.join(pyenvRoot, 'shims', 'python3'),
        params.pathApi.join(pyenvRoot, 'shims', 'python')
      ]
  const shim = await firstExecutable(shimCandidates, params.probeFs)
  return shim ? { pythonPath: shim, source: 'pyenv', activeToolchainLabel: 'Python (pyenv)' } : null
}

export async function probeSystemPython(params: {
  env: NodeJS.ProcessEnv
  pathApi: typeof path.posix | typeof path.win32
  isWindowsTarget: boolean
  trustedWorkspace: boolean
  projectRoot: string
  workspaceBoundary?: string | null
  probeFs: PythonInterpreterProbeFs
}): Promise<PythonInterpreterProbeResult | null> {
  const delimiter = params.isWindowsTarget ? ';' : ':'
  const rawDirs = getEnvValueCaseInsensitive(params.env, 'PATH')
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
  const fallbackDirs = params.isWindowsTarget ? [] : [...POSIX_SYSTEM_BIN_DIRS]
  const seen = new Set<string>()
  const dirs = [...rawDirs, ...fallbackDirs].filter((dir) => {
    if (!dir || !params.pathApi.isAbsolute(dir)) {
      return false
    }
    if (
      !isAllowedInTrustScope(
        dir,
        params.trustedWorkspace,
        params.projectRoot,
        params.workspaceBoundary
      )
    ) {
      return false
    }
    const key = comparablePathKey(dir)
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })
  const names = params.isWindowsTarget
    ? ['python3.exe', 'py.exe', 'python.exe']
    : ['python3', 'python']
  for (const name of names) {
    for (const dir of dirs) {
      const fullPath = params.pathApi.join(dir, name)
      if (await params.probeFs.isExecutable(fullPath)) {
        return { pythonPath: fullPath, source: 'system', activeToolchainLabel: 'Python (system)' }
      }
    }
  }
  return null
}

export function applyPythonInterpreterToConfig(
  base: Readonly<Record<string, unknown>> | undefined,
  pythonPath: string,
  defaultSettings?: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const root = isPlainObjectRecord(base) ? { ...base } : {}
  const prevPython = isPlainObjectRecord(root.python) ? root.python : {}
  const defaultBp = isPlainObjectRecord(defaultSettings?.basedpyright)
    ? defaultSettings.basedpyright
    : {}
  const defaultAnalysis = isPlainObjectRecord(defaultBp.analysis) ? defaultBp.analysis : undefined
  const prevBp = isPlainObjectRecord(root.basedpyright) ? root.basedpyright : {}
  const prevAnalysis = isPlainObjectRecord(prevBp.analysis) ? prevBp.analysis : {}
  return {
    ...root,
    python: { ...prevPython, pythonPath },
    ...(defaultAnalysis || Object.keys(prevAnalysis).length > 0
      ? { basedpyright: { ...prevBp, analysis: { ...defaultAnalysis, ...prevAnalysis } } }
      : {})
  }
}
