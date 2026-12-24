import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import type { GlobalSettings } from '../../../../../../shared/settings/global-settings-types'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../../../../shared/window-ownership/window-claim-types'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity
} from '../../../../../../shared/worktree/host-qualified-identity'
import type { Tab } from '../../../../../../shared/workspace-layout/tab-groups/tab-types'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import { changedRecordKeys } from '@/store/keyed-subscriptions/keyed-entity-store'
import { openFileIndex } from '@/store/slices/editor/tabs/workspace-editor-files'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'

export type DiffViewStyle = GlobalSettings['diffDefaultView']
export type DiffViewStyleKind = 'single-diff' | 'changes' | 'combined-diff'
export type DiffViewStyleRef = {
  readonly display: WorkspaceIdentity
  readonly tabId: string
  readonly entityId: string
  readonly kind: DiffViewStyleKind
  readonly contentKey: string
}
export type DiffViewStyleContentFile = Pick<
  OpenFile,
  | 'mode'
  | 'filePath'
  | 'worktreeId'
  | 'runtimeEnvironmentId'
  | 'externalSshTargetId'
  | 'operationProvenance'
  | 'diffSource'
  | 'combinedAreaFilter'
  | 'branchCompare'
  | 'commitCompare'
>
type DiffViewStyleRecord = { readonly ref: DiffViewStyleRef; readonly style: DiffViewStyle }

const DEFAULT_DIFF_VIEW_STYLE: DiffViewStyle = 'inline'
const styleRecords = new Map<string, DiffViewStyleRecord>()
const listenersByKey = new Map<string, Set<() => void>>()

export function isCombinedDiffFile(file: Pick<OpenFile, 'mode' | 'diffSource'>): boolean {
  return (
    file.mode === 'diff' &&
    (file.diffSource === 'combined-all' ||
      file.diffSource === 'combined-uncommitted' ||
      file.diffSource === 'combined-branch' ||
      file.diffSource === 'combined-commit')
  )
}

function resolveKind(file: Pick<OpenFile, 'mode' | 'diffSource'>): DiffViewStyleKind | null {
  return file.mode === 'edit'
    ? 'changes'
    : file.mode !== 'diff'
      ? null
      : isCombinedDiffFile(file)
        ? 'combined-diff'
        : 'single-diff'
}

// Excludes worktreeId so renaming a child worktree preserves views hosted in a parent Folder workspace.
function buildContentKey(file: DiffViewStyleContentFile, kind: DiffViewStyleKind): string {
  const ownerHost = getOpenFileExecutionHostId(file)
  const sshTargetId = file.externalSshTargetId?.trim() || null
  if (kind === 'changes') {
    return JSON.stringify([kind, ownerHost, sshTargetId, file.filePath])
  }
  const scope =
    file.diffSource === 'branch' || file.diffSource === 'combined-branch'
      ? [file.branchCompare?.baseRef ?? null, file.branchCompare?.compareRef ?? null]
      : file.diffSource === 'commit' || file.diffSource === 'combined-commit'
        ? [file.commitCompare?.commitOid ?? null, file.commitCompare?.parentOid ?? null]
        : null
  // Keep All Changes continuous when branch compare upgrades combined-uncommitted to combined-all.
  const source =
    kind === 'combined-diff' &&
    (file.diffSource === 'combined-all' || file.diffSource === 'combined-uncommitted')
      ? 'combined-working'
      : (file.diffSource ?? null)
  return JSON.stringify(
    kind === 'combined-diff'
      ? [
          kind,
          ownerHost,
          sshTargetId,
          file.filePath,
          source,
          file.combinedAreaFilter ?? null,
          scope
        ]
      : [kind, ownerHost, sshTargetId, file.filePath, source, scope]
  )
}

export function buildDiffViewStyleRefForFile(
  file: Pick<OpenFile, 'id'> & DiffViewStyleContentFile,
  viewStateScopeId: string | null | undefined,
  options?: {
    readonly tab?: Pick<Tab, 'worktreeId' | 'executionHostId'> | null
    readonly display?: WorkspaceIdentity
    readonly kind?: DiffViewStyleKind
  }
): DiffViewStyleRef | null {
  const tabId = viewStateScopeId ?? file.id
  const kind = options?.kind ?? resolveKind(file)
  if (!tabId || !kind) {
    return null
  }
  const display =
    options?.display ??
    workspaceIdentityOf(
      options?.tab?.executionHostId ?? getOpenFileExecutionHostId(file),
      options?.tab?.worktreeId ?? file.worktreeId
    )
  return { display, tabId, entityId: file.id, kind, contentKey: buildContentKey(file, kind) }
}

export const diffViewStyleStorageKey = (ref: Pick<DiffViewStyleRef, 'display' | 'tabId'>): string =>
  JSON.stringify([ref.display, ref.tabId])

const matchesRef = (a: DiffViewStyleRef, b: DiffViewStyleRef): boolean =>
  a.display === b.display &&
  a.tabId === b.tabId &&
  a.entityId === b.entityId &&
  a.kind === b.kind &&
  a.contentKey === b.contentKey

function fileMatchesRef(file: OpenFile, ref: DiffViewStyleRef): boolean {
  const kind = resolveKind(file)
  return kind === ref.kind && buildContentKey(file, kind) === ref.contentKey
}

export const resolveDiffViewStyle = (
  explicitStyle: DiffViewStyle | undefined,
  globalDefault: DiffViewStyle | undefined
): DiffViewStyle => explicitStyle ?? globalDefault ?? DEFAULT_DIFF_VIEW_STYLE

function notifyStyleKey(key: string): void {
  const listeners = listenersByKey.get(key)
  if (listeners) {
    Array.from(listeners).forEach((listener) => listener())
  }
}

export function subscribeDiffViewStyleKey(key: string, listener: () => void): () => void {
  const listeners = listenersByKey.get(key) ?? new Set<() => void>()
  listenersByKey.set(key, listeners)
  listeners.add(listener)
  return () => {
    const current = listenersByKey.get(key)
    current?.delete(listener)
    if (current?.size === 0) {
      listenersByKey.delete(key)
    }
  }
}

export function readDiffViewStyle(ref: DiffViewStyleRef): DiffViewStyle | undefined {
  const record = styleRecords.get(diffViewStyleStorageKey(ref))
  return record && matchesRef(record.ref, ref) ? record.style : undefined
}

export function setDiffViewStyle(ref: DiffViewStyleRef, style: DiffViewStyle): void {
  const key = diffViewStyleStorageKey(ref)
  const previous = styleRecords.get(key)
  if (previous && previous.style === style && matchesRef(previous.ref, ref)) {
    return
  }
  styleRecords.set(key, { ref: { ...ref }, style })
  notifyStyleKey(key)
}

export function clearDiffViewStyle(ref: DiffViewStyleRef): void {
  const key = diffViewStyleStorageKey(ref)
  const record = styleRecords.get(key)
  if (!record || !matchesRef(record.ref, ref)) {
    return
  }
  styleRecords.delete(key)
  notifyStyleKey(key)
}

const matchesTab = (tab: Tab, ref: DiffViewStyleRef, host: ExecutionHostId | undefined): boolean =>
  tab.id === ref.tabId &&
  tab.entityId === ref.entityId &&
  (tab.executionHostId === undefined || tab.executionHostId === host)

function matchesAnyFile(
  files: readonly OpenFile[],
  byId: ReadonlyMap<string, OpenFile>,
  hasDuplicateIds: boolean,
  ref: DiffViewStyleRef
): boolean {
  const file = hasDuplicateIds
    ? files.find((entry) => entry.id === ref.entityId && fileMatchesRef(entry, ref))
    : byId.get(ref.entityId)
  return file !== undefined && (hasDuplicateIds || fileMatchesRef(file, ref))
}

/** Inspects only existing style overrides; O(1) when none are set. */
export function reconcileDiffViewStyles(
  beforeTabs: AppState['unifiedTabsByWorktree'],
  afterTabs: AppState['unifiedTabsByWorktree'],
  beforeOpenFiles: readonly OpenFile[] | undefined,
  afterOpenFiles: readonly OpenFile[]
): void {
  const tabsChanged = beforeTabs !== afterTabs
  const filesChanged = beforeOpenFiles !== undefined && beforeOpenFiles !== afterOpenFiles
  if (styleRecords.size === 0 || (!tabsChanged && !filesChanged)) {
    return
  }
  const changedWorktrees = tabsChanged ? new Set(changedRecordKeys(beforeTabs, afterTabs)) : null
  const afterById = openFileIndex(afterOpenFiles)
  const beforeById = beforeOpenFiles ? openFileIndex(beforeOpenFiles) : null
  const hasDuplicateIds =
    afterById.size !== afterOpenFiles.length ||
    (beforeById !== null && beforeById.size !== (beforeOpenFiles?.length ?? 0))
  const toDelete: string[] = []
  const toRekey: [string, string, DiffViewStyleRecord][] = []
  const pushRekey = (oldKey: string, record: DiffViewStyleRecord, display: WorkspaceIdentity) => {
    const nextRef: DiffViewStyleRef = { ...record.ref, display }
    toRekey.push([oldKey, diffViewStyleStorageKey(nextRef), { ref: nextRef, style: record.style }])
  }

  for (const [key, record] of styleRecords) {
    const { ref } = record
    const priorFile = beforeById?.get(ref.entityId)
    const liveFile = afterById.get(ref.entityId)
    const unchangedUniqueFile =
      !hasDuplicateIds && priorFile !== undefined && priorFile === liveFile
    let cachedLiveMatch: boolean | undefined
    const isLiveMatch = (): boolean =>
      (cachedLiveMatch ??= matchesAnyFile(afterOpenFiles, afterById, hasDuplicateIds, ref))
    if (
      filesChanged &&
      beforeOpenFiles &&
      beforeById &&
      !unchangedUniqueFile &&
      matchesAnyFile(beforeOpenFiles, beforeById, hasDuplicateIds, ref) &&
      !isLiveMatch()
    ) {
      toDelete.push(key)
      continue
    }
    const displayWt = getWorktreeIdFromHostIdentity(ref.display)
    const displayHost = getExecutionHostIdFromWorktreeHostIdentity(ref.display)
    const hasTab = (tabs: readonly Tab[] | undefined): boolean =>
      tabs?.some((tab) => matchesTab(tab, ref, displayHost)) ?? false
    if (tabsChanged && changedWorktrees?.has(displayWt)) {
      if (!hasTab(beforeTabs[displayWt]) || hasTab(afterTabs[displayWt])) {
        continue
      }
      let movedTab: Tab | undefined
      for (const wt of changedWorktrees) {
        if (wt !== displayWt && !movedTab) {
          movedTab = afterTabs[wt]?.find((tab) => matchesTab(tab, ref, displayHost))
        }
      }
      // Cross-workspace rekey preserves existing contentKey; never overwrite on content swap.
      if (movedTab && displayHost !== undefined && isLiveMatch()) {
        pushRekey(
          key,
          record,
          workspaceIdentityOf(movedTab.executionHostId ?? displayHost, movedTab.worktreeId)
        )
      } else {
        toDelete.push(key)
      }
      continue
    }
    if (
      filesChanged &&
      !hasDuplicateIds &&
      ref.tabId === ref.entityId &&
      displayHost !== undefined &&
      priorFile &&
      liveFile &&
      priorFile !== liveFile &&
      priorFile.worktreeId === displayWt &&
      liveFile.worktreeId !== displayWt &&
      !hasTab(beforeTabs[displayWt]) &&
      !hasTab(afterTabs[displayWt]) &&
      isLiveMatch()
    ) {
      pushRekey(key, record, workspaceIdentityOf(displayHost, liveFile.worktreeId))
    }
  }

  const changedKeys = new Set<string>(toDelete)
  for (const key of toDelete) {
    styleRecords.delete(key)
  }
  for (const [oldKey] of toRekey) {
    styleRecords.delete(oldKey)
    changedKeys.add(oldKey)
  }
  for (const [, nextKey, record] of toRekey) {
    styleRecords.set(nextKey, record)
    changedKeys.add(nextKey)
  }
  Array.from(changedKeys).forEach(notifyStyleKey)
}
