import { readdir, readFile } from 'node:fs/promises'
import type {
  LspApplyWorkspaceEditParams,
  LspRenamedPathEntry
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { findNestedGitMetadataConflict } from './workspace-edit-nested-git-guard'
import {
  validateWorkspaceTargetPath,
  type ResolvedWorkspaceTargetPath,
  type WorkspaceBoundaryContext
} from './workspace-edit-path-guard'
import {
  collectOrderedOperations,
  isLosslessUtf8Buffer,
  verifyWorkspaceEditDiskPrecondition
} from './workspace-edit-precondition-check'
import { applyUtf16TextEditsPreservingEol } from './workspace-edit-utf16-text-edits'
import { VirtualWorkspaceFs } from './workspace-edit-virtual-fs'

export type StagedDiskStep =
  | { kind: 'create-file'; target: ResolvedWorkspaceTargetPath }
  | { kind: 'write-file'; target: ResolvedWorkspaceTargetPath; content: string; mode?: number }
  | { kind: 'rename-path'; from: ResolvedWorkspaceTargetPath; to: ResolvedWorkspaceTargetPath }
  | { kind: 'delete-path'; target: ResolvedWorkspaceTargetPath; recursive: boolean }

export type StagedWorkspaceEditPlan =
  | {
      ok: true
      steps: StagedDiskStep[]
      modifiedDiskPaths: string[]
      createdPaths: string[]
      deletedPaths: string[]
      renamedPaths: LspRenamedPathEntry[]
    }
  | { ok: false; conflictReason: string }

function failPlan(conflictReason: string): StagedWorkspaceEditPlan {
  return { ok: false, conflictReason }
}

function isStrictDescendantKey(candidateKey: string, rootKey: string): boolean {
  if (candidateKey === rootKey) {
    return false
  }
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  return candidateKey.startsWith(prefix)
}

export async function buildStagedWorkspaceEditPlan(
  params: LspApplyWorkspaceEditParams,
  boundary: WorkspaceBoundaryContext
): Promise<StagedWorkspaceEditPlan> {
  const openBufferKeys = new Set<string>()
  for (const openPath of params.openBufferPaths ?? []) {
    const validated = await validateWorkspaceTargetPath(openPath, boundary)
    if (!validated.ok) {
      return { ok: false, conflictReason: validated.reason }
    }
    openBufferKeys.add(validated.target.key)
  }

  for (const precondition of params.preconditions ?? []) {
    const failure = await verifyWorkspaceEditDiskPrecondition(precondition, boundary)
    if (failure) {
      return { ok: false, conflictReason: failure }
    }
  }

  const virtualFs = new VirtualWorkspaceFs(boundary)
  const steps: StagedDiskStep[] = []
  const modifiedSet = new Set<string>()
  const createdSet = new Set<string>()
  const deletedSet = new Set<string>()
  const renamedPaths: LspRenamedPathEntry[] = []

  for (const op of collectOrderedOperations(params.edit)) {
    if ('kind' in op) {
      if (op.kind === 'create') {
        const res = await validateWorkspaceTargetPath(op.uri, boundary)
        if (!res.ok) {
          return { ok: false, conflictReason: res.reason }
        }
        const loaded = await virtualFs.loadEntry(res.target)
        if (!loaded.ok) {
          return { ok: false, conflictReason: loaded.reason }
        }
        const current = loaded.entry
        if (current.kind !== 'missing') {
          if (op.options?.overwrite === true) {
            if (current.kind === 'dir') {
              return failPlan(`Cannot overwrite directory: ${res.target.logicalPath}`)
            }
          } else if (op.options?.ignoreIfExists === true) {
            continue
          } else {
            return failPlan(`Target file already exists: ${res.target.logicalPath}`)
          }
        }
        const ancFailure = await virtualFs.ensureVirtualAncestorsAreDirectories(res.target)
        if (ancFailure) {
          return { ok: false, conflictReason: ancFailure }
        }
        virtualFs.recordFileWrite(res.target, '', null)
        steps.push({ kind: 'create-file', target: res.target })
        createdSet.add(res.target.logicalPath)
        deletedSet.delete(res.target.logicalPath)
        continue
      }

      if (op.kind === 'rename') {
        const oldRes = await validateWorkspaceTargetPath(op.oldUri, boundary)
        if (!oldRes.ok) {
          return { ok: false, conflictReason: oldRes.reason }
        }
        const newRes = await validateWorkspaceTargetPath(op.newUri, boundary)
        if (!newRes.ok) {
          return { ok: false, conflictReason: newRes.reason }
        }
        if (isStrictDescendantKey(newRes.target.key, oldRes.target.key)) {
          return {
            ok: false,
            conflictReason: `Cannot rename directory into itself: ${oldRes.target.logicalPath}`
          }
        }
        const sourceLoaded = await virtualFs.loadEntry(oldRes.target)
        if (!sourceLoaded.ok) {
          return { ok: false, conflictReason: sourceLoaded.reason }
        }
        const source = sourceLoaded.entry
        if (source.kind === 'missing') {
          return {
            ok: false,
            conflictReason: `Source path to rename does not exist: ${oldRes.target.logicalPath}`
          }
        }
        if (source.kind === 'dir' && source.physicalOriginFsPath !== null) {
          const gitConflict = await findNestedGitMetadataConflict(
            source.physicalOriginFsPath,
            oldRes.target.logicalPath
          )
          if (gitConflict) {
            return { ok: false, conflictReason: gitConflict }
          }
        }
        const sameKey = oldRes.target.key === newRes.target.key
        if (!sameKey) {
          const destLoaded = await virtualFs.loadEntry(newRes.target)
          if (!destLoaded.ok) {
            return { ok: false, conflictReason: destLoaded.reason }
          }
          if (destLoaded.entry.kind !== 'missing') {
            if (op.options?.overwrite === true) {
              if (destLoaded.entry.kind === 'dir') {
                return failPlan(
                  `Cannot overwrite directory on rename: ${newRes.target.logicalPath}`
                )
              }
            } else if (op.options?.ignoreIfExists === true) {
              continue
            } else {
              return failPlan(`Destination path already exists: ${newRes.target.logicalPath}`)
            }
          }
        }
        if (oldRes.target.logicalPath === newRes.target.logicalPath) {
          continue
        }
        const ancFailure = await virtualFs.ensureVirtualAncestorsAreDirectories(newRes.target)
        if (ancFailure) {
          return { ok: false, conflictReason: ancFailure }
        }
        virtualFs.recordRename(oldRes.target, newRes.target, source, openBufferKeys)
        steps.push({ kind: 'rename-path', from: oldRes.target, to: newRes.target })
        renamedPaths.push({
          fromPath: oldRes.target.logicalPath,
          toPath: newRes.target.logicalPath
        })
        continue
      }

      const delRes = await validateWorkspaceTargetPath(op.uri, boundary)
      if (!delRes.ok) {
        return { ok: false, conflictReason: delRes.reason }
      }
      const delLoaded = await virtualFs.loadEntry(delRes.target)
      if (!delLoaded.ok) {
        return { ok: false, conflictReason: delLoaded.reason }
      }
      const existing = delLoaded.entry
      const recursive = op.options?.recursive === true
      if (existing.kind === 'missing') {
        if (op.options?.ignoreIfNotExists === true) {
          continue
        }
        return {
          ok: false,
          conflictReason: `Target path to delete does not exist: ${delRes.target.logicalPath}`
        }
      }
      if (existing.kind === 'dir') {
        if (existing.physicalOriginFsPath !== null) {
          const gitConflict = await findNestedGitMetadataConflict(
            existing.physicalOriginFsPath,
            delRes.target.logicalPath
          )
          if (gitConflict) {
            return { ok: false, conflictReason: gitConflict }
          }
        }
        if (!recursive) {
          const diskEntries =
            existing.physicalOriginFsPath !== null
              ? await readdir(existing.physicalOriginFsPath).catch(() => ['non-empty'])
              : []
          if (diskEntries.length > 0 || virtualFs.hasNonMissingDescendant(delRes.target.key)) {
            return {
              ok: false,
              conflictReason: `Cannot delete non-empty directory without recursive option: ${delRes.target.logicalPath}`
            }
          }
        }
      }
      virtualFs.recordDelete(delRes.target, recursive, openBufferKeys)
      steps.push({ kind: 'delete-path', target: delRes.target, recursive })
      deletedSet.add(delRes.target.logicalPath)
      continue
    }

    const editRes = await validateWorkspaceTargetPath(op.textDocument.uri, boundary)
    if (!editRes.ok) {
      return { ok: false, conflictReason: editRes.reason }
    }
    if (op.edits.length === 0 || openBufferKeys.has(editRes.target.key)) {
      continue
    }
    const editLoaded = await virtualFs.loadEntry(editRes.target)
    if (!editLoaded.ok) {
      return { ok: false, conflictReason: editLoaded.reason }
    }
    const entry = editLoaded.entry
    if (entry.kind === 'missing' || (entry.kind === 'file' && entry.isDanglingSymlink)) {
      return failPlan(`Target file for text edit does not exist: ${editRes.target.logicalPath}`)
    }
    if (entry.kind === 'dir') {
      return failPlan(`Target path for text edit is a directory: ${editRes.target.logicalPath}`)
    }
    let currentText = entry.content
    if (currentText === undefined) {
      if (!entry.physicalOriginFsPath) {
        return failPlan(
          `Target file has no readable backing content: ${editRes.target.logicalPath}`
        )
      }
      const rawBytes = await readFile(entry.physicalOriginFsPath)
      if (!isLosslessUtf8Buffer(rawBytes)) {
        return failPlan(`Target file is not lossless UTF-8 text: ${editRes.target.logicalPath}`)
      }
      currentText = rawBytes.toString('utf8')
    }
    const edited = applyUtf16TextEditsPreservingEol(currentText, op.edits)
    if (!edited.ok) {
      return { ok: false, conflictReason: `${edited.reason} (${editRes.target.logicalPath})` }
    }
    virtualFs.recordFileWrite(
      editRes.target,
      edited.content,
      entry.physicalOriginFsPath,
      entry.mode
    )
    steps.push({
      kind: 'write-file',
      target: editRes.target,
      content: edited.content,
      mode: entry.mode
    })
    if (!createdSet.has(editRes.target.logicalPath)) {
      modifiedSet.add(editRes.target.logicalPath)
    }
  }

  return {
    ok: true,
    steps,
    modifiedDiskPaths: [...modifiedSet],
    createdPaths: [...createdSet],
    deletedPaths: [...deletedSet],
    renamedPaths
  }
}
