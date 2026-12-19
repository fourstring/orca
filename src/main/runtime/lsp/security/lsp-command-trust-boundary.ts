import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type {
  LspCommandCandidate,
  LspServerDescriptor
} from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { isPathInsideWorkspaceRoot } from '../descriptor-registry/lsp-project-root-resolver'
import { parseWslUncLocation } from '../process-launch/wsl-lsp-uri-translator'

export const UNTRUSTED_DISALLOWED_LSP_ARGS = ['--query-driver', '-query-driver'] as const

const TWO_TOKEN_BLOCKED_FLAGS = new Set(['--query-driver', '-query-driver'])

const UNTRUSTED_STRIPPED_ENV_KEYS = new Set([
  'node_options',
  'pythonstartup',
  'ld_preload',
  'ld_library_path',
  'dyld_insert_libraries',
  'dyld_framework_path',
  'rustc',
  'rustdoc',
  'cargo_build_rustc',
  'rustc_wrapper',
  'cargo_build_rustc_wrapper',
  'rubyopt',
  'perl5opt',
  'nodefaultcurrentdirectoryinexepath'
])

const WORKSPACE_SENSITIVE_PATH_ENV_KEYS = new Set(['virtual_env', 'conda_prefix', 'pythonuserbase'])

export function isRelativeCommandOrPath(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    return true
  }
  if (
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('.\\') ||
    trimmed.startsWith('..\\') ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\')
  ) {
    return true
  }
  return (
    (trimmed.includes('/') || trimmed.includes('\\')) &&
    !path.posix.isAbsolute(trimmed) &&
    !path.win32.isAbsolute(trimmed)
  )
}

function collectComparableWorkspaceRoots(
  projectRoot?: string | null,
  workspaceBoundary?: string | null
): string[] {
  const roots: string[] = []
  for (const raw of [projectRoot, workspaceBoundary]) {
    const trimmed = raw?.trim()
    if (!trimmed) {
      continue
    }
    roots.push(trimmed)
    const wsl = parseWslUncLocation(trimmed)
    if (wsl?.linuxPath && wsl.linuxPath !== '/') {
      roots.push(wsl.linuxPath)
    }
  }
  return roots
}

export function isPathOrRelativeInsideWorkspace(
  targetPath: string,
  projectRoot?: string | null,
  workspaceBoundary?: string | null
): boolean {
  if (isRelativeCommandOrPath(targetPath)) {
    return true
  }
  const roots = collectComparableWorkspaceRoots(projectRoot, workspaceBoundary)
  return roots.some((root) => isPathInsideWorkspaceRoot(targetPath, root))
}

export function hasUntrustedWorkspaceCommandArg(
  args: readonly string[] | undefined,
  projectRoot?: string | null,
  workspaceBoundary?: string | null
): boolean {
  if (!args || args.length === 0) {
    return false
  }
  for (let idx = 0; idx < args.length; idx += 1) {
    const arg = args[idx].trim()
    if (!arg) {
      continue
    }
    if (arg === '--tsdk') {
      const next = args[idx + 1]
      if (
        next !== undefined &&
        isPathOrRelativeInsideWorkspace(next, projectRoot, workspaceBoundary)
      ) {
        return true
      }
      idx += 1
      continue
    }
    if (arg.startsWith('--tsdk=')) {
      if (
        isPathOrRelativeInsideWorkspace(arg.slice('--tsdk='.length), projectRoot, workspaceBoundary)
      ) {
        return true
      }
      continue
    }
    if (arg.startsWith('-')) {
      if (TWO_TOKEN_BLOCKED_FLAGS.has(arg)) {
        idx += 1
      }
      continue
    }
    if (isPathOrRelativeInsideWorkspace(arg, projectRoot, workspaceBoundary)) {
      return true
    }
  }
  return false
}

export function isCandidateAllowedInUntrustedWorkspace(
  candidate: LspCommandCandidate,
  projectRoot?: string | null,
  workspaceBoundary?: string | null
): boolean {
  if (candidate.requiresWorkspaceTrust || candidate.source === 'workspace') {
    return false
  }
  if (isPathOrRelativeInsideWorkspace(candidate.command, projectRoot, workspaceBoundary)) {
    return false
  }
  if (hasUntrustedWorkspaceCommandArg(candidate.args, projectRoot, workspaceBoundary)) {
    return false
  }
  return true
}

export async function isResolvedBinaryInsideUntrustedWorkspace(params: {
  resolvedBinary: string
  projectRoot: string
  workspaceBoundary?: string | null
  realpathFn?: (target: string) => Promise<string>
}): Promise<boolean> {
  const { resolvedBinary, projectRoot, workspaceBoundary } = params
  if (isPathOrRelativeInsideWorkspace(resolvedBinary, projectRoot, workspaceBoundary)) {
    return true
  }
  const resolveReal = params.realpathFn ?? realpath
  const roots = collectComparableWorkspaceRoots(projectRoot, workspaceBoundary)
  const [realBinary, ...realRoots] = await Promise.all([
    resolveReal(resolvedBinary).catch(() => null),
    ...roots.map((root) => resolveReal(root).catch(() => null))
  ])
  const binaryForms = [resolvedBinary, ...(realBinary ? [realBinary] : [])]
  const rootForms = [
    ...roots,
    ...realRoots.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
  ]
  return binaryForms.some((bin) => rootForms.some((root) => isPathInsideWorkspaceRoot(bin, root)))
}

export function sanitizeUntrustedCommandArgs(
  rawArgs: readonly string[],
  descriptor: LspServerDescriptor,
  options: {
    trustedWorkspace: boolean
    disallowedArgs?: readonly string[]
    projectRoot?: string | null
    workspaceBoundary?: string | null
  }
): string[] {
  if (options.trustedWorkspace) {
    return [...rawArgs]
  }
  const blocked = new Set<string>([
    ...UNTRUSTED_DISALLOWED_LSP_ARGS,
    ...(descriptor.workspaceTrust?.disallowedUntrustedArgs ?? []),
    ...(options.disallowedArgs ?? [])
  ])
  const sanitized: string[] = []
  for (let idx = 0; idx < rawArgs.length; idx += 1) {
    const arg = rawArgs[idx]
    const eqIdx = arg.indexOf('=')
    const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg
    if (blocked.has(arg) || blocked.has(flagName)) {
      if (eqIdx === -1 && TWO_TOKEN_BLOCKED_FLAGS.has(flagName) && idx + 1 < rawArgs.length) {
        const nextArg = rawArgs[idx + 1]
        if (!nextArg.startsWith('-')) {
          idx += 1
        }
      }
      continue
    }
    if (flagName === '--tsdk') {
      const tsdkVal = eqIdx !== -1 ? arg.slice(eqIdx + 1) : rawArgs[idx + 1]
      if (
        tsdkVal !== undefined &&
        isPathOrRelativeInsideWorkspace(tsdkVal, options.projectRoot, options.workspaceBoundary)
      ) {
        if (eqIdx === -1) {
          idx += 1
        }
        continue
      }
    }
    sanitized.push(arg)
  }
  return sanitized
}

function normalizeSafeExternalHostPath(
  rawEntry: string,
  projectRoot: string,
  workspaceBoundary: string | null | undefined,
  platform: NodeJS.Platform,
  pathApi: typeof path.posix | typeof path.win32
): string | null {
  const entry = rawEntry.trim().replace(/^"(.*)"$/, '$1')
  if (
    !entry ||
    !pathApi.isAbsolute(entry) ||
    (platform === 'win32' && entry.startsWith('\\') && !entry.startsWith('\\\\')) ||
    isPathOrRelativeInsideWorkspace(entry, projectRoot, workspaceBoundary)
  ) {
    return null
  }
  return entry
}

export function sanitizeUntrustedCandidateEnv(
  env: Readonly<Record<string, string | undefined>>,
  projectRoot: string,
  workspaceBoundary?: string | null,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  const delimiter = platform === 'win32' ? ';' : ':'
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue
    }
    const lowerKey = key.toLowerCase()
    if (UNTRUSTED_STRIPPED_ENV_KEYS.has(lowerKey)) {
      continue
    }
    if (WORKSPACE_SENSITIVE_PATH_ENV_KEYS.has(lowerKey)) {
      const safePath = normalizeSafeExternalHostPath(
        value,
        projectRoot,
        workspaceBoundary,
        platform,
        pathApi
      )
      if (safePath) {
        sanitized[key] = safePath
      }
      continue
    }
    if (lowerKey === 'path' || lowerKey === 'pythonpath') {
      const safeEntries = value
        .split(delimiter)
        .map((entry) =>
          normalizeSafeExternalHostPath(entry, projectRoot, workspaceBoundary, platform, pathApi)
        )
        .filter((entry): entry is string => entry !== null)
      if (lowerKey === 'path' || safeEntries.length > 0) {
        sanitized[key] = safeEntries.join(delimiter)
      }
      continue
    }
    sanitized[key] = value
  }
  if (platform === 'win32') {
    sanitized.NoDefaultCurrentDirectoryInExePath = '1'
  }
  return sanitized
}
