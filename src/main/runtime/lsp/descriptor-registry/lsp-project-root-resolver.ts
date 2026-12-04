import { readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { assertRuntimeReadWslDistroRunning } from '../../integrations/git/runtime-wsl-background-read-gate'
import { parseWslUncLocation } from '../process-launch/wsl-lsp-uri-translator'

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:(?:[/\\]|$)/

export type LspProjectRootProbeFs = {
  exists(candidatePath: string): Promise<boolean>
  readDirNames(dirPath: string): Promise<string[]>
}

const defaultProbeFs: LspProjectRootProbeFs = {
  async exists(candidatePath: string): Promise<boolean> {
    try {
      await stat(candidatePath)
      return true
    } catch {
      return false
    }
  },
  async readDirNames(dirPath: string): Promise<string[]> {
    try {
      return await readdir(dirPath)
    } catch {
      return []
    }
  }
}

export function isWindowsStylePath(targetPath: string): boolean {
  return (
    WINDOWS_DRIVE_PREFIX.test(targetPath) ||
    targetPath.startsWith('\\\\') ||
    parseWslUncLocation(targetPath) !== null
  )
}

export function normalizeHostFilesystemPath(targetPath: string): string {
  const wslUnc = parseWslUncLocation(targetPath)
  if (wslUnc) {
    const cleanTail =
      wslUnc.linuxPath === '/' ? '\\' : wslUnc.linuxPath.replace(/\/+$/, '').replace(/\//g, '\\')
    return `\\\\${wslUnc.authority}\\${wslUnc.distro}${cleanTail}`
  }
  if (isWindowsStylePath(targetPath)) {
    const normalized = path.win32.normalize(targetPath.replace(/\//g, '\\'))
    const root = path.win32.parse(normalized).root
    const trimmed = normalized.length > root.length ? normalized.replace(/\\+$/, '') : normalized
    return WINDOWS_DRIVE_PREFIX.test(trimmed)
      ? `${trimmed[0].toUpperCase()}${trimmed.slice(1)}`
      : trimmed
  }
  const normalized = path.posix.normalize(targetPath)
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

export function comparablePathKey(targetPath: string): string {
  const normalizedPath = normalizeHostFilesystemPath(targetPath)
  const wslUnc = parseWslUncLocation(normalizedPath)
  if (wslUnc) {
    const tail = wslUnc.linuxPath === '/' ? '' : wslUnc.linuxPath.replace(/\/+$/, '')
    const foldedTail = /^\/mnt\/[a-zA-Z](?:\/|$)/.test(tail) ? tail.toLowerCase() : tail
    return `//wsl/${wslUnc.distro.toLowerCase()}${foldedTail}`
  }
  if (isWindowsStylePath(normalizedPath)) {
    return normalizedPath.replace(/\\/g, '/').toLowerCase()
  }
  return normalizedPath
}

export function isPathInsideWorkspaceRoot(filePath: string, workspaceRoot: string): boolean {
  const fileKey = comparablePathKey(filePath)
  const rootKey = comparablePathKey(workspaceRoot)
  if (fileKey === rootKey) {
    return true
  }
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  return fileKey.startsWith(prefix)
}

function isUnboundedAncestorDirectory(
  candidateDir: string,
  pathApi: typeof path.posix | typeof path.win32
): boolean {
  if (pathApi.dirname(candidateDir) === candidateDir) {
    return true
  }
  const home = os.homedir()
  return Boolean(home) && comparablePathKey(candidateDir) === comparablePathKey(home)
}

function globSegmentToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

async function directoryMatchesMarker(
  dirPath: string,
  marker: string,
  pathApi: typeof path.posix | typeof path.win32,
  probeFs: LspProjectRootProbeFs
): Promise<boolean> {
  if (!marker.includes('*') && !marker.includes('?')) {
    return probeFs.exists(pathApi.join(dirPath, marker))
  }
  const segments = marker.replace(/\\/g, '/').split('/').filter(Boolean)
  let currentDirs = [dirPath]
  for (let idx = 0; idx < segments.length; idx += 1) {
    const segment = segments[idx]
    const isLast = idx === segments.length - 1
    const nextDirs: string[] = []
    if (segment.includes('*') || segment.includes('?')) {
      const matcher = globSegmentToRegExp(segment)
      for (const baseDir of currentDirs) {
        const entries = await probeFs.readDirNames(baseDir)
        for (const entry of entries) {
          if (matcher.test(entry)) {
            if (isLast) {
              return true
            }
            nextDirs.push(pathApi.join(baseDir, entry))
          }
        }
      }
    } else {
      for (const baseDir of currentDirs) {
        const candidate = pathApi.join(baseDir, segment)
        if (await probeFs.exists(candidate)) {
          if (isLast) {
            return true
          }
          nextDirs.push(candidate)
        }
      }
    }
    currentDirs = nextDirs
    if (currentDirs.length === 0) {
      return false
    }
  }
  return false
}

export async function resolveProjectRootForDescriptor(params: {
  filePath: string
  workspaceRoot?: string | null
  descriptor: Pick<LspServerDescriptor, 'rootMarkers' | 'singleFileSupport'>
  executionHostId?: string
  probeFs?: LspProjectRootProbeFs
  assertWslDistroRunning?: typeof assertRuntimeReadWslDistroRunning
}): Promise<string | null> {
  const normalizedFile = normalizeHostFilesystemPath(params.filePath)
  const pathApi = isWindowsStylePath(normalizedFile) ? path.win32 : path.posix
  const startDir = pathApi.dirname(normalizedFile)
  const normalizedWorkspace = params.workspaceRoot
    ? normalizeHostFilesystemPath(params.workspaceRoot)
    : null
  const insideWorkspace =
    normalizedWorkspace !== null && isPathInsideWorkspaceRoot(normalizedFile, normalizedWorkspace)

  if (
    params.descriptor.rootMarkers.length > 0 &&
    (insideWorkspace || normalizedWorkspace === null)
  ) {
    const wslCheckPath = normalizedWorkspace ?? normalizedFile
    const wslUnc = parseWslUncLocation(wslCheckPath)
    if (
      wslUnc &&
      (params.executionHostId ?? LOCAL_EXECUTION_HOST_ID) === LOCAL_EXECUTION_HOST_ID &&
      (params.assertWslDistroRunning !== undefined || params.probeFs === undefined)
    ) {
      const checkWsl = params.assertWslDistroRunning ?? assertRuntimeReadWslDistroRunning
      await checkWsl(
        { worktree: { path: wslCheckPath }, executionHostId: LOCAL_EXECUTION_HOST_ID },
        wslUnc.distro
      )
    }

    const probeFs = params.probeFs ?? defaultProbeFs
    let current = startDir
    while (true) {
      // Without an explicit workspaceRoot boundary, never root a language server at $HOME or `/`.
      if (normalizedWorkspace === null && isUnboundedAncestorDirectory(current, pathApi)) {
        break
      }
      for (const marker of params.descriptor.rootMarkers) {
        if (await directoryMatchesMarker(current, marker, pathApi, probeFs)) {
          return current
        }
      }
      if (
        normalizedWorkspace &&
        comparablePathKey(current) === comparablePathKey(normalizedWorkspace)
      ) {
        break
      }
      const parent = pathApi.dirname(current)
      if (parent === current) {
        break
      }
      if (normalizedWorkspace && !isPathInsideWorkspaceRoot(parent, normalizedWorkspace)) {
        break
      }
      current = parent
    }
  }

  if (normalizedWorkspace && (insideWorkspace || params.descriptor.singleFileSupport)) {
    return normalizedWorkspace
  }
  if (params.descriptor.singleFileSupport && !isUnboundedAncestorDirectory(startDir, pathApi)) {
    return startDir
  }
  return null
}
