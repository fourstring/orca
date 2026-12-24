// Per-workspace/per-host frame slice rekeying to keep colliding bare paths isolated (WP3D r2 Group 2).

import {
  canonicalExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { buildOwnedEditorFileId } from '../../slices/editor/file-ids/editor-file-ids'
import { isEditorTabContentType } from '../../slices/editor/tabs/editor-tab-content-type'
import type { OpenFile } from '../../slices/editor/types/open-file'
import type { FrameDraftHandoffMeta } from './frame-slice-editor-views'
import type { LayoutFrameSlices } from './workspace-layout-frame-slices'
import {
  effectiveFrameEditorHost,
  hasConflictingTabHost,
  isSameFrameEditorRecord,
  tabHostForEntity
} from './frame-editor-record-identity'

const wsEntityKey = (worktreeId: string, entityId: string): string => `${worktreeId}\0${entityId}`

function findUniqueNonConflictingTabHost(
  tabs: readonly Tab[] | undefined,
  entityId: string
): { readonly host: ExecutionHostId | undefined; readonly conflict: boolean } {
  let host: ExecutionHostId | undefined
  for (const tab of tabs ?? []) {
    if (
      !isEditorTabContentType(tab.contentType) ||
      tab.entityId !== entityId ||
      !tab.executionHostId
    ) {
      continue
    }
    const canon = canonicalExecutionHostId(tab.executionHostId) ?? tab.executionHostId
    if (host !== undefined && host !== canon) {
      return { host: undefined, conflict: true }
    }
    host = canon
  }
  return { host, conflict: false }
}

function mintCollisionFreeFrameFileId(
  file: OpenFile,
  host: ExecutionHostId,
  usedIds: ReadonlySet<string>
): string {
  const preferred =
    file.mode === 'diff'
      ? `editor-diff:${encodeURIComponent(file.worktreeId)}:${encodeURIComponent(host)}:${encodeURIComponent(file.diffSource ?? 'unstaged')}:${encodeURIComponent(file.relativePath)}`
      : buildOwnedEditorFileId(file.filePath, file.worktreeId, file.runtimeEnvironmentId)
  if (!usedIds.has(preferred)) {
    return preferred
  }
  const hostQualified = `editor:${encodeURIComponent(file.worktreeId)}:${encodeURIComponent(host)}:${encodeURIComponent(file.filePath)}`
  if (!usedIds.has(hostQualified)) {
    return hostQualified
  }
  let suffix = 2
  while (usedIds.has(`${hostQualified}:${suffix}`)) {
    suffix += 1
  }
  return `${hostQualified}:${suffix}`
}

/** Disambiguate incoming bare/colliding frame file IDs against existing records on other folders or hosts. */
export function rekeyConflictingFrameSlices(
  state: {
    readonly openFiles: readonly OpenFile[]
    readonly unifiedTabsByWorktree: Readonly<Record<string, readonly Tab[] | undefined>>
  },
  built: LayoutFrameSlices,
  keys: readonly string[]
): {
  readonly built: LayoutFrameSlices
  readonly existingTabHosts: ReadonlyMap<string, ExecutionHostId>
  readonly incomingTabHosts: ReadonlyMap<string, ExecutionHostId>
} {
  const scopedIncomingHosts = new Map<string, ExecutionHostId>()
  const conflictingIncomingScoped = new Set<string>()
  for (const key of keys) {
    const seen = new Set<string>()
    for (const tab of built.unifiedTabsByWorktree[key] ?? []) {
      if (!isEditorTabContentType(tab.contentType) || seen.has(tab.entityId)) {
        continue
      }
      seen.add(tab.entityId)
      const { host, conflict } = findUniqueNonConflictingTabHost(
        built.unifiedTabsByWorktree[key],
        tab.entityId
      )
      const scopedKey = wsEntityKey(key, tab.entityId)
      if (conflict) {
        conflictingIncomingScoped.add(scopedKey)
      } else if (host) {
        scopedIncomingHosts.set(scopedKey, host)
      }
    }
  }
  const existingTabHosts = new Map<string, ExecutionHostId>()
  const incomingTabHosts = new Map<string, ExecutionHostId>()
  if (built.openFiles.length === 0) {
    return { built, existingTabHosts, incomingTabHosts }
  }
  const resolveExistingHost = (file: OpenFile): ExecutionHostId | undefined => {
    if (existingTabHosts.has(file.id)) {
      return existingTabHosts.get(file.id)
    }
    const host = tabHostForEntity(state.unifiedTabsByWorktree, file.worktreeId, file.id)
    if (host) {
      existingTabHosts.set(file.id, host)
    }
    return host
  }
  const existingById = new Map(state.openFiles.map((file) => [file.id, file]))
  const usedIds = new Set<string>([
    ...state.openFiles.map((file) => file.id),
    ...built.openFiles.map((file) => file.id)
  ])
  const idMapByWorktree = new Map<string, Map<string, string>>()
  const origFilesById = new Map<string, OpenFile[]>()
  const nextIdByIndex = new Map<number, string>()
  const rejectedDraftIndices = new Set<number>()
  const claimedBatchIds = new Set<string>()
  const recordMapping = (worktreeId: string, fromId: string, toId: string): void => {
    let map = idMapByWorktree.get(worktreeId)
    if (!map) {
      map = new Map()
      idMapByWorktree.set(worktreeId, map)
    }
    map.set(fromId, toId)
  }

  for (let index = 0; index < built.openFiles.length; index += 1) {
    const incoming = built.openFiles[index]!
    const list = origFilesById.get(incoming.id) ?? []
    list.push(incoming)
    origFilesById.set(incoming.id, list)
    const scopedKey = wsEntityKey(incoming.worktreeId, incoming.id)
    const inHost = scopedIncomingHosts.get(scopedKey)
    const ambiguousHost =
      conflictingIncomingScoped.has(scopedKey) || hasConflictingTabHost(incoming, inHost)
    if (ambiguousHost) {
      rejectedDraftIndices.add(index)
    }
    const sameIdExisting = existingById.get(incoming.id)
    if (
      !ambiguousHost &&
      !claimedBatchIds.has(incoming.id) &&
      sameIdExisting &&
      isSameFrameEditorRecord(sameIdExisting, incoming, resolveExistingHost(sameIdExisting), inHost)
    ) {
      claimedBatchIds.add(incoming.id)
      nextIdByIndex.set(index, incoming.id)
      if (inHost) {
        incomingTabHosts.set(incoming.id, inHost)
      }
      continue
    }
    const priorRekeyed = ambiguousHost
      ? undefined
      : state.openFiles.find(
          (candidate) =>
            !claimedBatchIds.has(candidate.id) &&
            candidate.worktreeId === incoming.worktreeId &&
            candidate.filePath === incoming.filePath &&
            candidate.mode === incoming.mode &&
            isSameFrameEditorRecord(candidate, incoming, resolveExistingHost(candidate), inHost)
        )
    if (priorRekeyed) {
      claimedBatchIds.add(priorRekeyed.id)
      nextIdByIndex.set(index, priorRekeyed.id)
      if (priorRekeyed.id !== incoming.id) {
        recordMapping(incoming.worktreeId, incoming.id, priorRekeyed.id)
      }
      if (inHost) {
        incomingTabHosts.set(priorRekeyed.id, inHost)
      }
      continue
    }
    if (sameIdExisting || claimedBatchIds.has(incoming.id)) {
      const host = effectiveFrameEditorHost(incoming, inHost)
      const nextId = mintCollisionFreeFrameFileId(incoming, host, usedIds)
      usedIds.add(nextId)
      claimedBatchIds.add(nextId)
      nextIdByIndex.set(index, nextId)
      recordMapping(incoming.worktreeId, incoming.id, nextId)
      if (inHost) {
        incomingTabHosts.set(nextId, inHost)
      }
      continue
    }
    claimedBatchIds.add(incoming.id)
    nextIdByIndex.set(index, incoming.id)
    if (inHost) {
      incomingTabHosts.set(incoming.id, inHost)
    }
  }

  if (idMapByWorktree.size === 0 && rejectedDraftIndices.size === 0) {
    return { built, existingTabHosts, incomingTabHosts }
  }
  const openFiles = built.openFiles.map((file, index) => {
    const nextId = nextIdByIndex.get(index) ?? file.id
    const wsMap = idMapByWorktree.get(file.worktreeId)
    const nextSource = file.markdownPreviewSourceFileId
      ? (wsMap?.get(file.markdownPreviewSourceFileId) ?? file.markdownPreviewSourceFileId)
      : file.markdownPreviewSourceFileId
    const stripDraft = rejectedDraftIndices.has(index)
    if (nextId === file.id && nextSource === file.markdownPreviewSourceFileId && !stripDraft) {
      return file
    }
    return {
      ...file,
      id: nextId,
      ...(nextSource !== undefined ? { markdownPreviewSourceFileId: nextSource } : {}),
      ...(stripDraft ? { isDirty: false, lastKnownDiskSignature: undefined } : {})
    }
  })
  const resolveTabRemap = (key: string, tab: Tab): string | undefined => {
    const direct = idMapByWorktree.get(key)?.get(tab.entityId)
    if (direct !== undefined) {
      return direct
    }
    const owners = origFilesById.get(tab.entityId)
    if (!owners || owners.length !== 1 || owners[0]!.worktreeId === key) {
      return undefined
    }
    return idMapByWorktree.get(owners[0]!.worktreeId)?.get(tab.entityId)
  }
  const unifiedTabsByWorktree = { ...built.unifiedTabsByWorktree }
  const activeFileIdByWorktree = { ...built.activeFileIdByWorktree }
  for (const key of keys) {
    const tabs = built.unifiedTabsByWorktree[key]
    if (tabs) {
      let tabsChanged = false
      const nextTabs = tabs.map((tab) => {
        const nextEntityId = isEditorTabContentType(tab.contentType)
          ? resolveTabRemap(key, tab)
          : undefined
        if (!nextEntityId || nextEntityId === tab.entityId) {
          return tab
        }
        tabsChanged = true
        return { ...tab, entityId: nextEntityId }
      })
      if (tabsChanged) {
        unifiedTabsByWorktree[key] = nextTabs
      }
    }
    const activeId = built.activeFileIdByWorktree[key]
    const nextActive = activeId ? idMapByWorktree.get(key)?.get(activeId) : undefined
    if (nextActive) {
      activeFileIdByWorktree[key] = nextActive
    }
  }
  const remapPerFile = <T>(
    record: Readonly<Record<string, T>> | undefined,
    dropRejected: boolean
  ): Record<string, T> | undefined => {
    if (!record) {
      return undefined
    }
    const out: Record<string, T> = {}
    const handledOrig = new Set<string>()
    for (let index = 0; index < built.openFiles.length; index += 1) {
      const origId = built.openFiles[index]!.id
      const nextId = nextIdByIndex.get(index) ?? origId
      handledOrig.add(origId)
      if (dropRejected && rejectedDraftIndices.has(index)) {
        continue
      }
      if (Object.hasOwn(record, origId)) {
        out[nextId] = record[origId]!
      }
    }
    for (const [k, v] of Object.entries(record)) {
      if (!handledOrig.has(k) && !(k in out)) {
        out[k] = v
      }
    }
    return out
  }
  const editorDrafts = remapPerFile(built.editorDrafts, true) ?? built.editorDrafts
  const frameDraftHandoffMeta = remapPerFile<FrameDraftHandoffMeta>(
    built.frameDraftHandoffMeta,
    true
  )
  const markdownFrontmatterVisible =
    remapPerFile(built.markdownFrontmatterVisible, false) ?? built.markdownFrontmatterVisible
  return {
    built: {
      ...built,
      openFiles,
      editorDrafts,
      markdownFrontmatterVisible,
      unifiedTabsByWorktree,
      activeFileIdByWorktree,
      ...(frameDraftHandoffMeta ? { frameDraftHandoffMeta } : {})
    },
    existingTabHosts,
    incomingTabHosts
  }
}
