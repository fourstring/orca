import {
  comparablePathKey,
  isPathInsideWorkspaceRoot,
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import { fileUriToHostPath, isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import { parseWslUncLocation } from '../process-launch/wsl-lsp-uri-translator'
import {
  compileWatchedGlobRegExp,
  fileChangeTypeToWatchKindBit,
  isIgnoredLspWatchedPath,
  LSP_FILE_CHANGE_TYPE,
  LSP_WATCH_KIND,
  type LspFileChangeType
} from './lsp-watched-glob-compiler'

export {
  compileWatchedGlobRegExp,
  fileChangeTypeToWatchKindBit,
  isIgnoredLspWatchedPath,
  LSP_FILE_CHANGE_TYPE,
  LSP_WATCH_KIND,
  type LspFileChangeType
}

export type LspWatchedFileSpec = {
  readonly pattern: string
  readonly basePath?: string
  readonly kind: number
}

export type LspWatchedFileChangeInput = {
  readonly filePath: string
  readonly type: LspFileChangeType
}

const WINDOWS_DRIVE_POSIX_PATTERN = /^[A-Za-z]:\//

export function buildStaticWatchedFileSpecs(
  staticGlobs: readonly string[] | undefined
): LspWatchedFileSpec[] {
  if (!staticGlobs || staticGlobs.length === 0) {
    return []
  }
  const specs: LspWatchedFileSpec[] = []
  const seen = new Set<string>()
  for (const raw of staticGlobs) {
    const pattern = raw.trim()
    if (!pattern || seen.has(pattern)) {
      continue
    }
    seen.add(pattern)
    specs.push({ pattern, kind: LSP_WATCH_KIND.All })
  }
  return specs
}

function extractBaseUriString(rawBaseUri: unknown): string | null {
  if (typeof rawBaseUri === 'string' && rawBaseUri.trim()) {
    return rawBaseUri.trim()
  }
  if (
    isPlainObjectRecord(rawBaseUri) &&
    typeof rawBaseUri.uri === 'string' &&
    rawBaseUri.uri.trim()
  ) {
    return rawBaseUri.uri.trim()
  }
  return null
}

function normalizeWatchKind(rawKind: unknown): number {
  if (typeof rawKind === 'number' && Number.isFinite(rawKind)) {
    return Math.trunc(rawKind) & LSP_WATCH_KIND.All
  }
  return LSP_WATCH_KIND.All
}

export function parseWatchedFileSpecsFromRegisterOptions(
  registerOptions: unknown
): LspWatchedFileSpec[] {
  if (!isPlainObjectRecord(registerOptions) || !Array.isArray(registerOptions.watchers)) {
    return []
  }
  const specs: LspWatchedFileSpec[] = []
  for (const watcher of registerOptions.watchers) {
    if (!isPlainObjectRecord(watcher)) {
      continue
    }
    const kind = normalizeWatchKind(watcher.kind)
    const globPattern = watcher.globPattern
    if (typeof globPattern === 'string') {
      const pattern = globPattern.trim()
      if (pattern) {
        specs.push({ pattern, kind })
      }
      continue
    }
    if (isPlainObjectRecord(globPattern) && typeof globPattern.pattern === 'string') {
      const pattern = globPattern.pattern.trim()
      if (!pattern) {
        continue
      }
      const baseUri = extractBaseUriString(globPattern.baseUri)
      const basePath = baseUri ? normalizeHostFilesystemPath(fileUriToHostPath(baseUri)) : undefined
      specs.push({ pattern, ...(basePath ? { basePath } : {}), kind })
    }
  }
  return specs
}

export function extractWatchedFileSpecsFromDynamicCapabilities(
  dynamicCapabilities: Readonly<Record<string, unknown>> | undefined,
  staticGlobs: readonly string[] | undefined
): LspWatchedFileSpec[] {
  const combined = [...buildStaticWatchedFileSpecs(staticGlobs)]
  const watchedEntries = dynamicCapabilities?.['workspace/didChangeWatchedFiles']
  if (Array.isArray(watchedEntries)) {
    for (const entry of watchedEntries) {
      combined.push(...parseWatchedFileSpecsFromRegisterOptions(entry))
    }
  }
  return deduplicateWatchedFileSpecs(combined)
}

export function deduplicateWatchedFileSpecs(
  specs: readonly LspWatchedFileSpec[]
): LspWatchedFileSpec[] {
  const byScopeAndPattern = new Map<string, LspWatchedFileSpec>()
  for (const spec of specs) {
    const key = `${spec.basePath ? comparablePathKey(spec.basePath) : ''}\0${spec.pattern}`
    const existing = byScopeAndPattern.get(key)
    if (existing) {
      byScopeAndPattern.set(key, {
        pattern: existing.pattern,
        ...(existing.basePath ? { basePath: existing.basePath } : {}),
        kind: (existing.kind | spec.kind) & LSP_WATCH_KIND.All
      })
    } else {
      byScopeAndPattern.set(key, spec)
    }
  }
  return [...byScopeAndPattern.values()]
}

function toNormalizedPosixPath(filePath: string): string {
  const wsl = parseWslUncLocation(filePath)
  if (wsl) {
    return wsl.linuxPath
  }
  return normalizeHostFilesystemPath(filePath).replace(/\\/g, '/')
}

function relativePosixToBase(filePath: string, baseRoot: string): string {
  const normFile = toNormalizedPosixPath(filePath)
  const normRoot = toNormalizedPosixPath(baseRoot).replace(/\/+$/, '')
  if (normFile.length <= normRoot.length) {
    return ''
  }
  return normFile.slice(normRoot.length).replace(/^\/+/, '')
}

function isCaseInsensitiveHostPath(targetPath: string): boolean {
  return isWindowsStylePath(targetPath) && parseWslUncLocation(targetPath) === null
}

export function matchesWatchedFileSpec(
  change: LspWatchedFileChangeInput,
  projectRoot: string,
  spec: LspWatchedFileSpec
): boolean {
  if (
    isIgnoredLspWatchedPath(change.filePath) ||
    (spec.kind & fileChangeTypeToWatchKindBit(change.type)) === 0
  ) {
    return false
  }
  const normalizedPattern = spec.pattern.replace(/\\/g, '/')
  if (
    !spec.basePath &&
    (normalizedPattern.startsWith('/') || WINDOWS_DRIVE_POSIX_PATTERN.test(normalizedPattern))
  ) {
    const absPosix = toNormalizedPosixPath(change.filePath)
    return compileWatchedGlobRegExp(normalizedPattern, {
      caseInsensitive: isCaseInsensitiveHostPath(change.filePath)
    }).test(absPosix)
  }
  const effectiveRoot = spec.basePath ?? projectRoot
  if (!isPathInsideWorkspaceRoot(change.filePath, effectiveRoot)) {
    return false
  }
  const relPath = relativePosixToBase(change.filePath, effectiveRoot)
  if (!relPath) {
    return false
  }
  return compileWatchedGlobRegExp(normalizedPattern, {
    caseInsensitive: isCaseInsensitiveHostPath(effectiveRoot)
  }).test(relPath)
}

export function matchesAnyWatchedFileSpec(
  change: LspWatchedFileChangeInput,
  projectRoot: string,
  specs: readonly LspWatchedFileSpec[]
): boolean {
  if (specs.length === 0 || isIgnoredLspWatchedPath(change.filePath)) {
    return false
  }
  return specs.some((spec) => matchesWatchedFileSpec(change, projectRoot, spec))
}

export function collapseCoveredWatchRoots(roots: readonly string[]): string[] {
  const deduped = new Map<string, string>()
  for (const raw of roots) {
    const normalized = normalizeHostFilesystemPath(raw)
    const key = comparablePathKey(normalized)
    if (!deduped.has(key)) {
      deduped.set(key, normalized)
    }
  }
  const sorted = [...deduped.values()].sort(
    (left, right) => comparablePathKey(left).length - comparablePathKey(right).length
  )
  const minimal: string[] = []
  for (const candidate of sorted) {
    if (!minimal.some((existing) => isPathInsideWorkspaceRoot(candidate, existing))) {
      minimal.push(candidate)
    }
  }
  return minimal
}

export function collectWatchRootsForSpecs(
  projectRoot: string,
  specs: readonly LspWatchedFileSpec[]
): string[] {
  if (specs.length === 0) {
    return []
  }
  const roots: string[] = []
  for (const spec of specs) {
    if (spec.kind === 0) {
      continue
    }
    roots.push(spec.basePath ?? projectRoot)
  }
  return collapseCoveredWatchRoots(roots)
}
