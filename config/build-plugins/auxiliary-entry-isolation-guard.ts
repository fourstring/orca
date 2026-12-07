import path from 'node:path'
import type { Plugin, Rollup } from 'vite'
import { collectReachableModules, type ModuleInfoLookup } from './reachable-module-closure'

export const AUXILIARY_ENTRY_RELATIVE_PATH = 'src/renderer/src/auxiliary-main.tsx'

export const AUXILIARY_FORBIDDEN_PRIMARY_ONLY_RELATIVE_PATHS = [
  'src/renderer/src/App.tsx',
  'src/renderer/src/main.tsx',
  'src/renderer/src/lib/pane-manager/terminal-rendering/pane-webgl-renderer.ts',
  'src/renderer/src/components/browser-pane/host-guest/client-pages/browser-client-page-renderer-installation.ts'
] as const

export type PathResolveNamespace = Pick<typeof path, 'resolve'>

export type AuxiliaryEntryIsolationGuardOptions = {
  readonly rootDir?: string
  readonly pathNamespace?: PathResolveNamespace
}

function stripModuleQueryAndHash(moduleId: string): string | null {
  if (moduleId.startsWith('\0')) {
    return null
  }
  const queryIndex = moduleId.search(/[?#]/)
  const cleanId = queryIndex === -1 ? moduleId : moduleId.slice(0, queryIndex)
  return cleanId.length > 0 ? cleanId : null
}

function normalizeDriveLetterCase(resolvedPath: string): string {
  return /^[a-z]:[\\/]/u.test(resolvedPath)
    ? `${resolvedPath[0].toUpperCase()}${resolvedPath.slice(1)}`
    : resolvedPath
}

function resolveComparablePath(pathNamespace: PathResolveNamespace, ...segments: string[]): string {
  return normalizeDriveLetterCase(pathNamespace.resolve(...segments))
}

export function resolveProjectRootFromViteRoot(
  viteRoot: string,
  pathNamespace: PathResolveNamespace = path
): string {
  const trimmed = viteRoot.replaceAll('\\', '/').replace(/\/+$/u, '')
  return trimmed.endsWith('/src/renderer')
    ? resolveComparablePath(pathNamespace, viteRoot, '../..')
    : resolveComparablePath(pathNamespace, viteRoot)
}

export function normalizeRollupModulePath(
  moduleId: string,
  pathNamespace: PathResolveNamespace = path
): string | null {
  const cleanId = stripModuleQueryAndHash(moduleId)
  return cleanId ? resolveComparablePath(pathNamespace, cleanId) : null
}

function isAuxiliaryInputPath(candidate: string): boolean {
  const clean = stripModuleQueryAndHash(candidate)
  if (!clean) {
    return false
  }
  const normalized = clean.replaceAll('\\', '/')
  return (
    normalized === 'auxiliary' ||
    normalized === 'auxiliary.html' ||
    normalized.endsWith('/auxiliary.html') ||
    normalized.endsWith('/auxiliary-main.tsx')
  )
}

export function rollupInputIncludesAuxiliaryEntry(input: Rollup.InputOption | undefined): boolean {
  if (!input) {
    return false
  }
  if (typeof input === 'string') {
    return isAuxiliaryInputPath(input)
  }
  if (Array.isArray(input)) {
    return input.some((entry) => typeof entry === 'string' && isAuxiliaryInputPath(entry))
  }
  return Object.entries(input).some(
    ([name, value]) =>
      name === 'auxiliary' ||
      name === 'auxiliary.html' ||
      (typeof value === 'string' && isAuxiliaryInputPath(value))
  )
}

export function checkAuxiliaryEntryStaticIsolation(args: {
  readonly hasAuxiliaryInput: boolean
  readonly moduleIds: Iterable<string>
  readonly getModuleInfo: ModuleInfoLookup
  readonly rootDir?: string
  readonly pathNamespace?: PathResolveNamespace
}): string | null {
  if (!args.hasAuxiliaryInput) {
    return null
  }
  const pathNamespace = args.pathNamespace ?? path
  const rootDir = args.rootDir ?? process.cwd()
  const expectedEntryPath = resolveComparablePath(
    pathNamespace,
    rootDir,
    AUXILIARY_ENTRY_RELATIVE_PATH
  )

  const matchingEntryIds: string[] = []
  for (const id of args.moduleIds) {
    if (normalizeRollupModulePath(id, pathNamespace) === expectedEntryPath) {
      matchingEntryIds.push(id)
    }
  }

  if (matchingEntryIds.length === 0) {
    return (
      `[auxiliary-entry-isolation-guard] Auxiliary HTML entry is configured, ` +
      `but expected entry module "${AUXILIARY_ENTRY_RELATIVE_PATH}" (${expectedEntryPath}) ` +
      `was not found in Rollup's module graph.`
    )
  }

  const forbiddenByResolvedPath = new Map<string, string>(
    AUXILIARY_FORBIDDEN_PRIMARY_ONLY_RELATIVE_PATHS.map((relPath) => [
      resolveComparablePath(pathNamespace, rootDir, relPath),
      relPath
    ])
  )

  const reachableIds = collectReachableModules(matchingEntryIds, args.getModuleInfo, false)
  const hitRelativePaths: string[] = []
  const seenForbidden = new Set<string>()
  for (const reachableId of reachableIds) {
    const resolved = normalizeRollupModulePath(reachableId, pathNamespace)
    if (!resolved) {
      continue
    }
    const forbiddenRel = forbiddenByResolvedPath.get(resolved)
    if (forbiddenRel && !seenForbidden.has(forbiddenRel)) {
      seenForbidden.add(forbiddenRel)
      hitRelativePaths.push(forbiddenRel)
    }
  }

  if (hitRelativePaths.length > 0) {
    return (
      `[auxiliary-entry-isolation-guard] Forbidden primary-only module reachable from ` +
      `auxiliary-main.tsx: ${hitRelativePaths.join(', ')}`
    )
  }

  return null
}

/** Build-only static import closure guard ensuring auxiliary-main.tsx stays isolated from primary-only graphs. */
export function createAuxiliaryEntryIsolationGuardPlugin(
  options: AuxiliaryEntryIsolationGuardOptions = {}
): Plugin {
  let hasAuxiliaryInput = false
  let resolvedProjectRoot: string | undefined
  return {
    name: 'orca-auxiliary-entry-isolation-guard',
    apply: 'build',
    configResolved(config) {
      const pathNamespace = options.pathNamespace ?? path
      resolvedProjectRoot = resolveProjectRootFromViteRoot(config.root, pathNamespace)
    },
    buildStart(inputOptions) {
      hasAuxiliaryInput = rollupInputIncludesAuxiliaryEntry(inputOptions.input)
    },
    buildEnd(buildError) {
      if (buildError || !hasAuxiliaryInput) {
        return
      }
      const violationMessage = checkAuxiliaryEntryStaticIsolation({
        hasAuxiliaryInput,
        moduleIds: this.getModuleIds(),
        getModuleInfo: (id) => this.getModuleInfo(id),
        rootDir: options.rootDir ?? resolvedProjectRoot,
        pathNamespace: options.pathNamespace
      })
      if (violationMessage) {
        this.error(violationMessage)
      }
    }
  }
}
