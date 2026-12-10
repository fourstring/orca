import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import {
  salvagedField,
  salvagedOptional,
  salvagingArray,
  salvagingRecord
} from '../validation/zod-salvage'
import type { DiffSource } from '../editor/views/editor-tab-view-types'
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
  diffSource?: DiffSource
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

export { encodeAuxiliaryEditorDeckRecord } from './auxiliary-editor-deck-encoding'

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
