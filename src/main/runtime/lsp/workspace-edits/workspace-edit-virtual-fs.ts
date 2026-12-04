import { lstat, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  comparablePathKey,
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import {
  validateWorkspaceTargetPath,
  type ResolvedWorkspaceTargetPath,
  type WorkspaceBoundaryContext
} from './workspace-edit-path-guard'

export type VirtualWorkspaceEntry =
  | { kind: 'missing' }
  | { kind: 'dir'; target: ResolvedWorkspaceTargetPath; physicalOriginFsPath: string | null }
  | {
      kind: 'file'
      target: ResolvedWorkspaceTargetPath
      physicalOriginFsPath: string | null
      content?: string
      mode?: number
      isDanglingSymlink?: boolean
    }

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

export function remapDescendantKeys(keys: Set<string>, fromKey: string, toKey: string): void {
  const prefix = `${fromKey}/`
  const moved: string[] = []
  for (const key of Array.from(keys)) {
    if (key === fromKey) {
      keys.delete(key)
      moved.push(toKey)
    } else if (key.startsWith(prefix)) {
      keys.delete(key)
      moved.push(`${toKey}/${key.slice(prefix.length)}`)
    }
  }
  for (const nextKey of moved) {
    keys.add(nextKey)
  }
}

function joinTargetSuffix(
  baseTarget: ResolvedWorkspaceTargetPath,
  relativePosixSuffix: string
): ResolvedWorkspaceTargetPath {
  if (!relativePosixSuffix) {
    return baseTarget
  }
  const logicalApi = isWindowsStylePath(baseTarget.logicalPath) ? path.win32 : path.posix
  const fsApi = isWindowsStylePath(baseTarget.fsPath) ? path.win32 : path.posix
  const segments = relativePosixSuffix.split('/').filter(Boolean)
  const logicalPath = normalizeHostFilesystemPath(
    logicalApi.join(baseTarget.logicalPath, ...segments)
  )
  const fsPath = fsApi.join(baseTarget.fsPath, ...segments)
  return { logicalPath, fsPath, key: comparablePathKey(logicalPath) }
}

async function probeDiskOriginEntry(
  target: ResolvedWorkspaceTargetPath,
  originFsPath: string
): Promise<VirtualWorkspaceEntry> {
  let linkStat: Awaited<ReturnType<typeof lstat>>
  try {
    linkStat = await lstat(originFsPath)
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) {
      return { kind: 'missing' }
    }
    throw error
  }

  if (linkStat.isSymbolicLink()) {
    const resolvedStat = await stat(originFsPath).catch(() => null)
    if (!resolvedStat) {
      return { kind: 'file', target, physicalOriginFsPath: originFsPath, isDanglingSymlink: true }
    }
    if (resolvedStat.isDirectory()) {
      return { kind: 'dir', target, physicalOriginFsPath: originFsPath }
    }
    return {
      kind: 'file',
      target,
      physicalOriginFsPath: originFsPath,
      mode: resolvedStat.mode & 0o7777
    }
  }
  if (linkStat.isDirectory()) {
    return { kind: 'dir', target, physicalOriginFsPath: originFsPath }
  }
  return { kind: 'file', target, physicalOriginFsPath: originFsPath, mode: linkStat.mode & 0o7777 }
}

export class VirtualWorkspaceFs {
  private readonly entries = new Map<string, VirtualWorkspaceEntry>()
  private readonly rootKey: string

  constructor(private readonly boundary: WorkspaceBoundaryContext) {
    this.rootKey = comparablePathKey(boundary.logicalRoot)
  }

  hasNonMissingDescendant(dirKey: string): boolean {
    const prefix = `${dirKey}/`
    for (const [key, entry] of this.entries.entries()) {
      if (key.startsWith(prefix) && entry.kind !== 'missing') {
        return true
      }
    }
    return false
  }

  async loadEntry(
    target: ResolvedWorkspaceTargetPath
  ): Promise<{ ok: true; entry: VirtualWorkspaceEntry } | { ok: false; reason: string }> {
    const direct = this.entries.get(target.key)
    if (direct) {
      return { ok: true, entry: direct }
    }

    const ancestorKeys = this.collectStrictAncestorKeysDeepestFirst(target.key)
    for (const ancestorKey of ancestorKeys) {
      const anc = this.entries.get(ancestorKey)
      if (!anc) {
        continue
      }
      if (anc.kind === 'missing' || anc.kind === 'file' || anc.physicalOriginFsPath === null) {
        const missing: VirtualWorkspaceEntry = { kind: 'missing' }
        this.entries.set(target.key, missing)
        return { ok: true, entry: missing }
      }

      const relSuffix = target.key.slice(ancestorKey.length + 1)
      const fsApi = isWindowsStylePath(anc.physicalOriginFsPath) ? path.win32 : path.posix
      const mappedOriginFsPath = fsApi.join(
        anc.physicalOriginFsPath,
        ...relSuffix.split('/').filter(Boolean)
      )
      const originCheck = await validateWorkspaceTargetPath(mappedOriginFsPath, this.boundary)
      if (!originCheck.ok) {
        return originCheck
      }
      const probed = await probeDiskOriginEntry(target, originCheck.target.fsPath)
      this.entries.set(target.key, probed)
      return { ok: true, entry: probed }
    }

    const probed = await probeDiskOriginEntry(target, target.fsPath)
    this.entries.set(target.key, probed)
    return { ok: true, entry: probed }
  }

  async ensureVirtualAncestorsAreDirectories(
    target: ResolvedWorkspaceTargetPath
  ): Promise<string | null> {
    const pathApi = isWindowsStylePath(target.logicalPath) ? path.win32 : path.posix
    const fsApi = isWindowsStylePath(target.fsPath) ? path.win32 : path.posix
    const ancestors: ResolvedWorkspaceTargetPath[] = []
    let curLogical = pathApi.dirname(target.logicalPath)
    let curFs = fsApi.dirname(target.fsPath)

    while (true) {
      const normLogical = normalizeHostFilesystemPath(curLogical)
      const key = comparablePathKey(normLogical)
      if (key === this.rootKey || !key.startsWith(`${this.rootKey}/`)) {
        break
      }
      ancestors.push({ logicalPath: normLogical, fsPath: curFs, key })
      const nextLogical = pathApi.dirname(curLogical)
      if (nextLogical === curLogical) {
        break
      }
      curLogical = nextLogical
      curFs = fsApi.dirname(curFs)
    }

    for (let i = ancestors.length - 1; i >= 0; i -= 1) {
      const anc = ancestors[i]
      const loaded = await this.loadEntry(anc)
      if (!loaded.ok) {
        return loaded.reason
      }
      if (loaded.entry.kind === 'file') {
        return `Ancestor path is a file, not a directory: ${anc.logicalPath}`
      }
      if (loaded.entry.kind === 'missing') {
        this.entries.set(anc.key, { kind: 'dir', target: anc, physicalOriginFsPath: null })
      }
    }
    return null
  }

  recordFileWrite(
    target: ResolvedWorkspaceTargetPath,
    content: string,
    physicalOriginFsPath: string | null,
    mode?: number
  ): void {
    this.entries.set(target.key, { kind: 'file', target, physicalOriginFsPath, content, mode })
  }

  recordRename(
    oldTarget: ResolvedWorkspaceTargetPath,
    newTarget: ResolvedWorkspaceTargetPath,
    sourceEntry: Exclude<VirtualWorkspaceEntry, { kind: 'missing' }>,
    openBufferKeys: Set<string>
  ): void {
    const prefix = `${oldTarget.key}/`
    const descendantUpdates: [string, VirtualWorkspaceEntry][] = []

    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (!key.startsWith(prefix)) {
        continue
      }
      const relSuffix = key.slice(prefix.length)
      const movedTarget = joinTargetSuffix(newTarget, relSuffix)
      this.entries.set(key, { kind: 'missing' })
      if (entry.kind === 'missing') {
        descendantUpdates.push([movedTarget.key, { kind: 'missing' }])
      } else if (entry.kind === 'dir') {
        descendantUpdates.push([
          movedTarget.key,
          { kind: 'dir', target: movedTarget, physicalOriginFsPath: entry.physicalOriginFsPath }
        ])
      } else {
        descendantUpdates.push([movedTarget.key, { ...entry, target: movedTarget }])
      }
    }

    this.entries.set(oldTarget.key, { kind: 'missing' })
    this.entries.set(
      newTarget.key,
      sourceEntry.kind === 'dir'
        ? { kind: 'dir', target: newTarget, physicalOriginFsPath: sourceEntry.physicalOriginFsPath }
        : { ...sourceEntry, target: newTarget }
    )
    for (const [movedKey, movedEntry] of descendantUpdates) {
      this.entries.set(movedKey, movedEntry)
    }
    remapDescendantKeys(openBufferKeys, oldTarget.key, newTarget.key)
  }

  recordDelete(
    target: ResolvedWorkspaceTargetPath,
    recursive: boolean,
    openBufferKeys: Set<string>
  ): void {
    this.entries.set(target.key, { kind: 'missing' })
    openBufferKeys.delete(target.key)
    if (!recursive) {
      return
    }
    const prefix = `${target.key}/`
    for (const key of Array.from(this.entries.keys())) {
      if (key.startsWith(prefix)) {
        this.entries.set(key, { kind: 'missing' })
      }
    }
    for (const key of Array.from(openBufferKeys)) {
      if (key.startsWith(prefix)) {
        openBufferKeys.delete(key)
      }
    }
  }

  private collectStrictAncestorKeysDeepestFirst(targetKey: string): string[] {
    const result: string[] = []
    let slashIdx = targetKey.lastIndexOf('/')
    while (slashIdx > this.rootKey.length) {
      const candidate = targetKey.slice(0, slashIdx)
      result.push(candidate)
      slashIdx = candidate.lastIndexOf('/')
    }
    return result
  }
}
