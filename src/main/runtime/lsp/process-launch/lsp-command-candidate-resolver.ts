import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  LspCommandCandidate,
  LspServerDescriptor
} from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'

const WINDOWS_EXECUTABLE_EXTENSIONS = ['.exe', '.cmd', '.bat', '.com'] as const
const POSIX_FALLBACK_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']

function isRelativeWorkspaceCommand(command: string): boolean {
  if (
    command.startsWith('./') ||
    command.startsWith('../') ||
    command.startsWith('.\\') ||
    command.startsWith('..\\')
  ) {
    return true
  }
  return (
    (command.includes('/') || command.includes('\\')) &&
    !path.posix.isAbsolute(command) &&
    !path.win32.isAbsolute(command)
  )
}

export function filterCandidatesForWorkspaceTrust(
  descriptor: LspServerDescriptor,
  trustedWorkspace: boolean
): LspCommandCandidate[] {
  if (trustedWorkspace) {
    return [...descriptor.commandCandidates]
  }
  if (
    descriptor.source === 'workspace' ||
    descriptor.workspaceTrust?.allowUntrustedStaticMode === false
  ) {
    return []
  }
  return descriptor.commandCandidates.filter(
    (candidate) =>
      !candidate.requiresWorkspaceTrust &&
      candidate.source !== 'workspace' &&
      !isRelativeWorkspaceCommand(candidate.command)
  )
}

export function sanitizeCandidateArgs(
  candidate: LspCommandCandidate,
  descriptor: LspServerDescriptor,
  options: {
    trustedWorkspace: boolean
    disallowedArgs?: readonly string[]
    extraArgs?: readonly string[]
  }
): string[] {
  const rawArgs = [...(candidate.args ?? []), ...(options.extraArgs ?? [])]
  if (options.trustedWorkspace) {
    return rawArgs
  }
  const blocked = new Set([
    ...(descriptor.workspaceTrust?.disallowedUntrustedArgs ?? []),
    ...(options.disallowedArgs ?? [])
  ])
  if (blocked.size === 0) {
    return rawArgs
  }
  return rawArgs.filter((arg) => {
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    return !blocked.has(arg) && !blocked.has(flagName)
  })
}

async function isRunnableFile(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const stats = await stat(filePath)
    if (!stats.isFile()) {
      return false
    }
    if (platform !== 'win32') {
      await access(filePath, fsConstants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

function getEnvPathValue(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find(
    (name) => name.toLowerCase() === 'path' && env[name] !== undefined
  )
  return (key ? env[key] : undefined) ?? ''
}

export async function resolveNativeCandidateBinary(
  command: string,
  projectRoot: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): Promise<string | null> {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const hasSeparator = command.includes('/') || (platform === 'win32' && command.includes('\\'))

  if (hasSeparator || pathApi.isAbsolute(command)) {
    const base = pathApi.isAbsolute(command) ? command : pathApi.resolve(projectRoot, command)
    const lower = base.toLowerCase()
    const names =
      platform === 'win32' && !WINDOWS_EXECUTABLE_EXTENSIONS.some((ext) => lower.endsWith(ext))
        ? [base, ...WINDOWS_EXECUTABLE_EXTENSIONS.map((ext) => `${base}${ext}`)]
        : [base]
    for (const candidatePath of names) {
      if (await isRunnableFile(candidatePath, platform)) {
        return candidatePath
      }
    }
    return null
  }

  const rawPath = getEnvPathValue(env)
  if (platform === 'win32') {
    const lower = command.toLowerCase()
    const names = WINDOWS_EXECUTABLE_EXTENSIONS.some((ext) => lower.endsWith(ext))
      ? [command]
      : WINDOWS_EXECUTABLE_EXTENSIONS.map((ext) => `${command}${ext}`)
    const dirs = rawPath
      .split(';')
      .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
      .filter((entry) => Boolean(entry) && path.win32.isAbsolute(entry))
    for (const dir of dirs) {
      for (const name of names) {
        const fullPath = path.win32.join(dir, name)
        if (await isRunnableFile(fullPath, 'win32')) {
          return fullPath
        }
      }
    }
    return null
  }

  const home = env.HOME || os.homedir()
  const extraDirs = [
    ...(home ? [path.posix.join(home, '.local/bin'), path.posix.join(home, '.cargo/bin')] : []),
    ...POSIX_FALLBACK_BIN_DIRS
  ]
  const seen = new Set<string>()
  const dirs = [...rawPath.split(':'), ...extraDirs].filter((dir) => {
    if (!dir || !path.posix.isAbsolute(dir) || seen.has(dir)) {
      return false
    }
    seen.add(dir)
    return true
  })
  for (const dir of dirs) {
    const fullPath = path.posix.join(dir, command)
    if (await isRunnableFile(fullPath, platform)) {
      return fullPath
    }
  }
  return null
}
