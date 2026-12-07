import { ownedEditorFileId } from '../workspace-session/workspace-session-pane-ownership'
import type { PersistedOpenFile } from '../workspace-session/workspace-session-state-types'
import type {
  AuxiliaryEditorDeckRecord,
  PersistedTabGroup,
  PersistedTabGroupLayoutNode,
  PersistedUnifiedTab
} from './auxiliary-editor-deck-types'

export type AuxiliaryEditorDecksBySlot = Record<string, AuxiliaryEditorDeckRecord>

export const AUXILIARY_EDITOR_DECK_KEYS = [
  'deckOpenFilesByWorkspace',
  'deckActiveFileByWorkspace',
  'deckTabsByWorkspace',
  'deckGroupsByWorkspace',
  'deckLayoutsByWorkspace',
  'deckActiveGroupByWorkspace',
  'deckActiveTabByWorkspace'
] as const

export type AuxiliaryEditorDeckFilter = {
  keepKey?: (key: string) => boolean
  keepFile?: (file: PersistedOpenFile, workspaceKey: string) => boolean
  keepTab?: (tab: PersistedUnifiedTab, workspaceKey: string) => boolean
  dropId?: (id: string, workspaceKey: string) => boolean
}

export function isAuxiliaryEditorDeckRecordEmpty(deck: AuxiliaryEditorDeckRecord): boolean {
  return (
    Object.values(deck.deckOpenFilesByWorkspace).every((list) => list.length === 0) &&
    Object.values(deck.deckTabsByWorkspace).every((list) => list.length === 0) &&
    Object.values(deck.deckGroupsByWorkspace).every((list) => list.length === 0) &&
    Object.keys(deck.deckLayoutsByWorkspace).length === 0 &&
    Object.values(deck.deckActiveFileByWorkspace).every((id) => id === null) &&
    Object.values(deck.deckActiveGroupByWorkspace).every((id) => id === null) &&
    Object.values(deck.deckActiveTabByWorkspace ?? {}).every((id) => id === null)
  )
}

function pruneLayoutForGroups(
  node: PersistedTabGroupLayoutNode,
  validIds: ReadonlySet<string>
): PersistedTabGroupLayoutNode | null {
  if (node.type === 'leaf') {
    return validIds.has(node.groupId) ? node : null
  }
  const first = pruneLayoutForGroups(node.first, validIds)
  const second = pruneLayoutForGroups(node.second, validIds)
  if (!first || !second) {
    return first ?? second
  }
  return first === node.first && second === node.second ? node : { ...node, first, second }
}

function fileCandidateIds(file: PersistedOpenFile, wk: string): string[] {
  return [
    file.filePath,
    ownedEditorFileId(file.filePath, file.worktreeId, file.runtimeEnvironmentId),
    ownedEditorFileId(file.filePath, wk, file.runtimeEnvironmentId)
  ]
}

export function filterAuxiliaryEditorDeck(
  deck: AuxiliaryEditorDeckRecord,
  filter: AuxiliaryEditorDeckFilter
): AuxiliaryEditorDeckRecord {
  const keepKey = filter.keepKey ?? (() => true)
  const keepFile = filter.keepFile ?? (() => true)
  const keepTab = filter.keepTab ?? (() => true)
  const dropId = filter.dropId ?? (() => false)
  let changed = false
  const emptiedWorkspaces = new Set<string>()
  const droppedFileIds = new Map<string, Set<string>>()
  const keptFirstFileId = new Map<string, string>()

  const deckOpenFilesByWorkspace: Record<string, PersistedOpenFile[]> = {}
  for (const [wk, files] of Object.entries(deck.deckOpenFilesByWorkspace)) {
    if (!keepKey(wk)) {
      changed = true
      continue
    }
    const kept = files.filter((f) => keepKey(f.worktreeId) && keepFile(f, wk))
    if (kept.length !== files.length) {
      changed = true
      const keptIds = new Set(kept.flatMap((f) => fileCandidateIds(f, wk)))
      const dropped = new Set<string>()
      for (const f of files) {
        if (!kept.includes(f)) {
          for (const cid of fileCandidateIds(f, wk)) {
            if (!keptIds.has(cid)) {
              dropped.add(cid)
            }
          }
        }
      }
      if (dropped.size > 0) {
        droppedFileIds.set(wk, dropped)
      }
      if (files.length > 0 && kept.length === 0) {
        emptiedWorkspaces.add(wk)
        continue
      }
    }
    if (kept[0]) {
      keptFirstFileId.set(
        wk,
        ownedEditorFileId(kept[0].filePath, kept[0].worktreeId, kept[0].runtimeEnvironmentId)
      )
    }
    deckOpenFilesByWorkspace[wk] = kept.length === files.length ? files : kept
  }

  const isBadId = (wk: string, id: string): boolean =>
    Boolean(droppedFileIds.get(wk)?.has(id)) || dropId(id, wk)

  const droppedTabIds = new Map<string, Set<string>>()
  const keptFirstTabId = new Map<string, string>()
  const emptiedTabWorkspaces = new Set<string>()
  const deckTabsByWorkspace: Record<string, PersistedUnifiedTab[]> = {}
  for (const [wk, tabs] of Object.entries(deck.deckTabsByWorkspace)) {
    if (!keepKey(wk) || emptiedWorkspaces.has(wk)) {
      changed = true
      continue
    }
    const kept = tabs.filter(
      (t) =>
        keepKey(t.worktreeId) && keepTab(t, wk) && !isBadId(wk, t.id) && !isBadId(wk, t.entityId)
    )
    if (kept.length !== tabs.length) {
      changed = true
      const keptSet = new Set(kept.map((t) => t.id))
      droppedTabIds.set(wk, new Set(tabs.filter((t) => !keptSet.has(t.id)).map((t) => t.id)))
      if (tabs.length > 0 && kept.length === 0) {
        emptiedTabWorkspaces.add(wk)
        continue
      }
    }
    if (kept[0]) {
      keptFirstTabId.set(wk, kept[0].id)
    }
    deckTabsByWorkspace[wk] = kept.length === tabs.length ? tabs : kept
  }

  const isBadTab = (wk: string, id: string): boolean =>
    Boolean(droppedTabIds.get(wk)?.has(id)) || isBadId(wk, id)

  const keptGroupIdsByWk = new Map<string, Set<string>>()
  const keptFirstGroupId = new Map<string, string>()
  const emptiedGroupWorkspaces = new Set<string>()
  const deckGroupsByWorkspace: Record<string, PersistedTabGroup[]> = {}
  for (const [wk, groups] of Object.entries(deck.deckGroupsByWorkspace)) {
    if (!keepKey(wk) || emptiedWorkspaces.has(wk) || emptiedTabWorkspaces.has(wk)) {
      changed = true
      continue
    }
    let wkChanged = false
    const keptGroups = groups.flatMap((g) => {
      if (!keepKey(g.worktreeId)) {
        wkChanged = true
        return []
      }
      const tabOrder = g.tabOrder.filter((id) => !isBadTab(wk, id))
      const recentTabIds = g.recentTabIds?.filter((id) => !isBadTab(wk, id))
      const activeDropped = g.activeTabId !== null && isBadTab(wk, g.activeTabId)
      if (tabOrder.length === 0 && g.tabOrder.length > 0) {
        wkChanged = true
        return []
      }
      if (
        tabOrder.length === g.tabOrder.length &&
        recentTabIds?.length === g.recentTabIds?.length &&
        !activeDropped
      ) {
        return [g]
      }
      wkChanged = true
      return [
        {
          ...g,
          tabOrder,
          activeTabId: activeDropped
            ? (recentTabIds?.at(-1) ?? tabOrder.at(-1) ?? null)
            : g.activeTabId,
          ...(recentTabIds !== undefined ? { recentTabIds } : {})
        }
      ]
    })
    if (wkChanged) {
      changed = true
      if (groups.length > 0 && keptGroups.length === 0) {
        emptiedGroupWorkspaces.add(wk)
        continue
      }
      keptGroupIdsByWk.set(wk, new Set(keptGroups.map((g) => g.id)))
    }
    if (keptGroups[0]) {
      keptFirstGroupId.set(wk, keptGroups[0].id)
    }
    deckGroupsByWorkspace[wk] = wkChanged ? keptGroups : groups
  }

  const dropSub = (wk: string): boolean =>
    !keepKey(wk) ||
    emptiedWorkspaces.has(wk) ||
    emptiedTabWorkspaces.has(wk) ||
    emptiedGroupWorkspaces.has(wk)

  const deckLayoutsByWorkspace: Record<string, PersistedTabGroupLayoutNode> = {}
  for (const [wk, layout] of Object.entries(deck.deckLayoutsByWorkspace)) {
    if (dropSub(wk)) {
      changed = true
      continue
    }
    const validGroups = keptGroupIdsByWk.get(wk)
    const pruned = validGroups ? pruneLayoutForGroups(layout, validGroups) : layout
    if (pruned !== layout) {
      changed = true
    }
    if (pruned) {
      deckLayoutsByWorkspace[wk] = pruned
    }
  }

  const deckActiveGroupByWorkspace: Record<string, string | null> = {}
  for (const [wk, groupId] of Object.entries(deck.deckActiveGroupByWorkspace)) {
    if (dropSub(wk)) {
      changed = true
      continue
    }
    const validGroups = keptGroupIdsByWk.get(wk)
    if (validGroups && groupId !== null && !validGroups.has(groupId)) {
      changed = true
      const fallback = keptFirstGroupId.get(wk) ?? null
      if (fallback !== null) {
        deckActiveGroupByWorkspace[wk] = fallback
      }
    } else {
      deckActiveGroupByWorkspace[wk] = groupId
    }
  }

  const deckActiveFileByWorkspace: Record<string, string | null> = {}
  for (const [wk, fileId] of Object.entries(deck.deckActiveFileByWorkspace)) {
    if (!keepKey(wk) || emptiedWorkspaces.has(wk)) {
      changed = true
      continue
    }
    if (fileId !== null && isBadId(wk, fileId)) {
      changed = true
      const fallback = keptFirstFileId.get(wk)
      if (fallback) {
        deckActiveFileByWorkspace[wk] = fallback
      }
    } else {
      deckActiveFileByWorkspace[wk] = fileId
    }
  }

  let deckActiveTabByWorkspace: Record<string, string | null> | undefined
  if (deck.deckActiveTabByWorkspace) {
    const nextActiveTab: Record<string, string | null> = {}
    for (const [wk, tabId] of Object.entries(deck.deckActiveTabByWorkspace)) {
      if (!keepKey(wk) || emptiedWorkspaces.has(wk) || emptiedTabWorkspaces.has(wk)) {
        changed = true
        continue
      }
      if (tabId !== null && isBadTab(wk, tabId)) {
        changed = true
        const fallback = keptFirstTabId.get(wk)
        if (fallback) {
          nextActiveTab[wk] = fallback
        }
      } else {
        nextActiveTab[wk] = tabId
      }
    }
    if (Object.keys(nextActiveTab).length > 0) {
      deckActiveTabByWorkspace = nextActiveTab
    } else if (Object.keys(deck.deckActiveTabByWorkspace).length > 0) {
      changed = true
    }
  }

  if (!changed) {
    return deck
  }
  return {
    deckOpenFilesByWorkspace,
    deckActiveFileByWorkspace,
    deckTabsByWorkspace,
    deckGroupsByWorkspace,
    deckLayoutsByWorkspace,
    deckActiveGroupByWorkspace,
    ...(deckActiveTabByWorkspace ? { deckActiveTabByWorkspace } : {})
  }
}

export function filterAuxiliaryEditorDeckWorkspaces(
  deck: AuxiliaryEditorDeckRecord,
  keepKey: (key: string) => boolean,
  keepFile: (file: PersistedOpenFile) => boolean = () => true
): AuxiliaryEditorDeckRecord {
  return filterAuxiliaryEditorDeck(deck, { keepKey, keepFile: (file) => keepFile(file) })
}
