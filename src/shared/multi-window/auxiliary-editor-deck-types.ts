import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import {
  salvagedField,
  salvagedOptional,
  salvagingArray,
  salvagingRecord
} from '../validation/zod-salvage'
import type { WorkspaceVisibleTabType } from '../workspace-layout/tab-groups/tab-types'
import { persistedOpenFileSchema } from '../workspace-session/workspace-session-editor-schema'
import type {
  PersistedOpenFile,
  WorkspaceSessionState
} from '../workspace-session/workspace-session-state-types'
import {
  tabGroupLayoutNodeSchema,
  tabGroupSchema,
  tabSchema
} from '../workspace-session/workspace-session-tab-schemas'

export type PersistedUnifiedTab = NonNullable<WorkspaceSessionState['unifiedTabs']>[string][number]
export type PersistedTabGroup = NonNullable<WorkspaceSessionState['tabGroups']>[string][number]
export type PersistedTabGroupLayoutNode = NonNullable<
  WorkspaceSessionState['tabGroupLayouts']
>[string]

export type AuxiliaryEditorDeckRecord = {
  deckOpenFilesByWorkspace: Record<string, PersistedOpenFile[]>
  deckActiveFileByWorkspace: Record<string, string | null>
  deckTabsByWorkspace: Record<string, PersistedUnifiedTab[]>
  deckGroupsByWorkspace: Record<string, PersistedTabGroup[]>
  deckLayoutsByWorkspace: Record<string, PersistedTabGroupLayoutNode>
  deckActiveGroupByWorkspace: Record<string, string | null>
  deckActiveTabByWorkspace?: Record<string, string | null>
}

export type AuxiliaryDeckSourceOpenFile = Omit<
  PersistedOpenFile,
  'dirtyDraftContent' | 'mirroredFromRuntimeSession'
> & {
  id: string
  mode: 'edit' | 'diff' | 'conflict-review' | 'markdown-preview' | 'check-details' | 'git-graph'
  isDirty?: boolean
  mirroredFromRuntimeSession?: boolean
}

export type AuxiliaryEditorDeckSnapshot = {
  openFiles: readonly AuxiliaryDeckSourceOpenFile[]
  editorDrafts?: Readonly<Record<string, string>>
  activeFileIdByWorktree?: Readonly<Record<string, string | null>>
  unifiedTabsByWorktree?: Readonly<Record<string, readonly PersistedUnifiedTab[]>>
  groupsByWorktree?: Readonly<Record<string, readonly PersistedTabGroup[]>>
  layoutByWorktree?: Readonly<Record<string, PersistedTabGroupLayoutNode>>
  activeGroupIdByWorktree?: Readonly<Record<string, string | null>>
  activeTabIdByWorktree?: Readonly<Record<string, string | null>>
}

const slotKeySchema = lazyZodSchema(() => z.string().min(1))
const workspaceKeySchema = lazyZodSchema(() => z.string())
const nullableStringSchema = lazyZodSchema(() => z.string().nullable())

function deckRecordField<V extends z.ZodType>(name: string, valueSchema: V) {
  return salvagedField(name, salvagingRecord(workspaceKeySchema, valueSchema), () => ({}))
}

export const auxiliaryEditorDeckRecordSchema: z.ZodType<AuxiliaryEditorDeckRecord> = lazyZodSchema(
  () =>
    z.object({
      deckOpenFilesByWorkspace: deckRecordField(
        'deckOpenFilesByWorkspace',
        salvagingArray(persistedOpenFileSchema)
      ),
      deckActiveFileByWorkspace: deckRecordField('deckActiveFileByWorkspace', nullableStringSchema),
      deckTabsByWorkspace: deckRecordField('deckTabsByWorkspace', salvagingArray(tabSchema)),
      deckGroupsByWorkspace: deckRecordField(
        'deckGroupsByWorkspace',
        salvagingArray(tabGroupSchema)
      ),
      deckLayoutsByWorkspace: deckRecordField('deckLayoutsByWorkspace', tabGroupLayoutNodeSchema),
      deckActiveGroupByWorkspace: deckRecordField(
        'deckActiveGroupByWorkspace',
        nullableStringSchema
      ),
      deckActiveTabByWorkspace: salvagedOptional(
        'deckActiveTabByWorkspace',
        salvagingRecord(workspaceKeySchema, nullableStringSchema)
      )
    })
)

export const auxiliaryEditorDecksBySlotSchema: z.ZodType<
  Record<string, AuxiliaryEditorDeckRecord>
> = lazyZodSchema(() => salvagingRecord(slotKeySchema, auxiliaryEditorDeckRecordSchema))

function pruneDeckLayoutForGroups(
  node: PersistedTabGroupLayoutNode,
  validGroupIds: ReadonlySet<string>
): PersistedTabGroupLayoutNode | null {
  if (node.type === 'leaf') {
    return validGroupIds.has(node.groupId) ? node : null
  }
  const first = pruneDeckLayoutForGroups(node.first, validGroupIds)
  const second = pruneDeckLayoutForGroups(node.second, validGroupIds)
  if (!first || !second) {
    return first ?? second
  }
  return { ...node, first, second }
}

function toPersistedOpenFile(
  file: AuxiliaryDeckSourceOpenFile,
  editorDrafts: Readonly<Record<string, string>>
): PersistedOpenFile {
  const isReadOnly = file.readOnly === true
  const dirtyDraftContent =
    !isReadOnly && (file.isDirty ?? true) ? editorDrafts[file.id] : undefined
  return {
    filePath: file.filePath,
    relativePath: file.relativePath,
    worktreeId: file.worktreeId,
    language: file.language,
    ...(file.isPreview ? { isPreview: true } : {}),
    ...(file.runtimeEnvironmentId !== undefined
      ? { runtimeEnvironmentId: file.runtimeEnvironmentId }
      : {}),
    ...(file.mirroredFromRuntimeSession === true ? { mirroredFromRuntimeSession: true } : {}),
    ...(file.externalSshTargetId !== undefined
      ? { externalSshTargetId: file.externalSshTargetId }
      : {}),
    ...(isReadOnly
      ? { readOnly: true, ...(file.liveTail === true ? { liveTail: true } : {}) }
      : {}),
    ...(dirtyDraftContent !== undefined ? { dirtyDraftContent } : {}),
    ...(!isReadOnly && file.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: file.lastKnownDiskSignature }
      : {})
  }
}

function buildPersistedGroups(
  tabs: readonly PersistedUnifiedTab[],
  groups: readonly PersistedTabGroup[]
): PersistedTabGroup[] {
  const validTabIds = new Set(tabs.map((tab) => tab.id))
  const tabIdsByGroup = new Map<string, string[]>()
  for (const tab of tabs) {
    ;(tabIdsByGroup.get(tab.groupId) ?? tabIdsByGroup.set(tab.groupId, []).get(tab.groupId)!).push(
      tab.id
    )
  }
  return groups.flatMap((group) => {
    const tabOrder = [
      ...new Set([
        ...group.tabOrder.filter((id) => validTabIds.has(id)),
        ...(tabIdsByGroup.get(group.id) ?? [])
      ])
    ]
    if (tabOrder.length === 0) {
      return []
    }
    const recentTabIds = group.recentTabIds?.filter((id) => validTabIds.has(id))
    const activeTabId =
      group.activeTabId && validTabIds.has(group.activeTabId)
        ? group.activeTabId
        : (recentTabIds?.at(-1) ?? tabOrder.at(-1) ?? null)
    return [
      {
        id: group.id,
        worktreeId: group.worktreeId,
        activeTabId,
        tabOrder,
        ...(recentTabIds !== undefined ? { recentTabIds } : {})
      }
    ]
  })
}

function pickAllowedIds(
  source: Readonly<Record<string, string | null>> | undefined,
  allowedByWorkspace: ReadonlyMap<string, ReadonlySet<string>>
): Record<string, string | null> {
  return Object.fromEntries(
    Object.entries(source ?? {}).filter(([workspaceId, id]) =>
      Boolean(id && allowedByWorkspace.get(workspaceId)?.has(id))
    )
  )
}

/** Encode a live renderer snapshot into a durable auxiliary deck, dropping transient diff/conflict/non-editor items. */
export function encodeAuxiliaryEditorDeckRecord(
  snapshot: AuxiliaryEditorDeckSnapshot
): AuxiliaryEditorDeckRecord {
  const editorDrafts = snapshot.editorDrafts ?? {}
  const deckOpenFilesByWorkspace: Record<string, PersistedOpenFile[]> = {}
  const editBackingIdsByWorkspace = new Map<string, Set<string>>()

  for (const file of snapshot.openFiles) {
    if (file.mode !== 'edit') {
      continue
    }
    ;(deckOpenFilesByWorkspace[file.worktreeId] ??= []).push(
      toPersistedOpenFile(file, editorDrafts)
    )
    const backingIds = editBackingIdsByWorkspace.get(file.worktreeId) ?? new Set<string>()
    backingIds.add(file.id)
    backingIds.add(file.filePath)
    editBackingIdsByWorkspace.set(file.worktreeId, backingIds)
  }

  const deckTabsByWorkspace: Record<string, PersistedUnifiedTab[]> = {}
  const deckGroupsByWorkspace: Record<string, PersistedTabGroup[]> = {}
  const deckLayoutsByWorkspace: Record<string, PersistedTabGroupLayoutNode> = {}
  const deckActiveGroupByWorkspace: Record<string, string | null> = {}
  const keptTabIdsByWorkspace = new Map<string, Set<string>>()

  for (const [workspaceId, rawTabs] of Object.entries(snapshot.unifiedTabsByWorktree ?? {})) {
    const backingIds = editBackingIdsByWorkspace.get(workspaceId)
    const candidateTabs = rawTabs.filter(
      (t) =>
        t.contentType === 'editor' &&
        !t.entityId.startsWith('html-preview::') &&
        Boolean(backingIds?.has(t.entityId))
    )
    if (candidateTabs.length === 0) {
      continue
    }
    const rawGroups = snapshot.groupsByWorktree?.[workspaceId] ?? []
    if (rawGroups.length === 0) {
      deckTabsByWorkspace[workspaceId] = candidateTabs
      keptTabIdsByWorkspace.set(workspaceId, new Set(candidateTabs.map((tab) => tab.id)))
      continue
    }
    const keptGroups = buildPersistedGroups(candidateTabs, rawGroups)
    const keptGroupIds = new Set(keptGroups.map((group) => group.id))
    const keptTabs = candidateTabs.filter((tab) => keptGroupIds.has(tab.groupId))
    if (keptGroups.length === 0 || keptTabs.length === 0) {
      continue
    }
    deckTabsByWorkspace[workspaceId] = keptTabs
    deckGroupsByWorkspace[workspaceId] = keptGroups
    const existingLayout = snapshot.layoutByWorktree?.[workspaceId]
    deckLayoutsByWorkspace[workspaceId] = (existingLayout
      ? pruneDeckLayoutForGroups(existingLayout, keptGroupIds)
      : null) ?? {
      type: 'leaf',
      groupId: keptGroups[0].id
    }
    const requestedGroup = snapshot.activeGroupIdByWorktree?.[workspaceId]
    deckActiveGroupByWorkspace[workspaceId] =
      requestedGroup && keptGroupIds.has(requestedGroup) ? requestedGroup : keptGroups[0].id
    keptTabIdsByWorkspace.set(workspaceId, new Set(keptTabs.map((tab) => tab.id)))
  }

  const deckActiveTabByWorkspace = pickAllowedIds(
    snapshot.activeTabIdByWorktree,
    keptTabIdsByWorkspace
  )
  return {
    deckOpenFilesByWorkspace,
    deckActiveFileByWorkspace: pickAllowedIds(
      snapshot.activeFileIdByWorktree,
      editBackingIdsByWorkspace
    ),
    deckTabsByWorkspace,
    deckGroupsByWorkspace,
    deckLayoutsByWorkspace,
    deckActiveGroupByWorkspace,
    ...(Object.keys(deckActiveTabByWorkspace).length > 0 ? { deckActiveTabByWorkspace } : {})
  }
}

function baseAuxiliaryHydrationSession(deck: AuxiliaryEditorDeckRecord) {
  return {
    activeRepoId: null,
    activeWorktreeId: null,
    activeTabId: null,
    tabsByWorktree: {},
    terminalLayoutsByTabId: {},
    openFilesByWorktree: deck.deckOpenFilesByWorkspace,
    unifiedTabs: deck.deckTabsByWorkspace
  }
}

function nonEmptyStringEntries(
  record: Readonly<Record<string, string | null>>
): [string, string][] {
  return Object.entries(record).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0
  )
}

/** Build the WorkspaceSessionState shape expected by hydrateTabsSession without referencing layout field keys in renderer code. */
export function toAuxiliaryHydrateTabsPayload(
  deck: AuxiliaryEditorDeckRecord
): WorkspaceSessionState {
  const activeTabs = deck.deckActiveTabByWorkspace
  return {
    ...baseAuxiliaryHydrationSession(deck),
    tabGroups: deck.deckGroupsByWorkspace,
    tabGroupLayouts: deck.deckLayoutsByWorkspace,
    activeGroupIdByWorktree: Object.fromEntries(
      nonEmptyStringEntries(deck.deckActiveGroupByWorkspace)
    ),
    ...(activeTabs && Object.keys(activeTabs).length > 0
      ? { activeTabIdByWorktree: activeTabs }
      : {})
  }
}

/** Build the WorkspaceSessionState shape expected by hydrateEditorSession without referencing layout field keys in renderer code. */
export function toAuxiliaryHydrateEditorPayload(
  deck: AuxiliaryEditorDeckRecord
): WorkspaceSessionState {
  return {
    ...baseAuxiliaryHydrationSession(deck),
    activeFileIdByWorktree: deck.deckActiveFileByWorkspace,
    activeTabTypeByWorktree: Object.fromEntries(
      nonEmptyStringEntries(deck.deckActiveFileByWorkspace).map(
        ([workspaceId]): [string, WorkspaceVisibleTabType] => [workspaceId, 'editor']
      )
    )
  }
}
