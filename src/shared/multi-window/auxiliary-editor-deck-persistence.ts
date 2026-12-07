import { structuralValuesEqual } from '../collections/structural-value-equality'
import type { ExecutionHostId } from '../execution-host/execution-host'
import {
  ownedEditorFileId,
  parseOwnedEditorFileId
} from '../workspace-session/workspace-session-pane-ownership'
import type { PersistedOpenFile } from '../workspace-session/workspace-session-state-types'
import type { AuxiliaryEditorDecksBySlot } from './auxiliary-editor-deck-filter'
import type {
  AuxiliaryEditorDeckRecord,
  PersistedTabGroupLayoutNode
} from './auxiliary-editor-deck-types'

export {
  AUXILIARY_EDITOR_DECK_KEYS,
  filterAuxiliaryEditorDeck,
  filterAuxiliaryEditorDeckWorkspaces,
  isAuxiliaryEditorDeckRecordEmpty,
  type AuxiliaryEditorDeckFilter,
  type AuxiliaryEditorDecksBySlot
} from './auxiliary-editor-deck-filter'
export {
  isTeammateAuxiliaryEditorId,
  isTeammateAuxiliaryWorkspaceKey,
  withoutTeammateAuxiliaryDeck,
  withoutTeammateAuxiliaryDecks
} from './auxiliary-editor-deck-teammate-sanitization'

export type AuxiliaryEditorDeckMapper = {
  inScope: (owner: string) => boolean
  mapOwnerKey: (owner: string) => string
  mapWorktreeId: (id: string) => string
  mapFile: (file: PersistedOpenFile) => PersistedOpenFile
  mapEditorId: (id: string) => string
  mapTabExecutionHostId?: (hostId: ExecutionHostId | undefined) => ExecutionHostId | undefined
  mergeDestination?: boolean
}

export function remapAuxiliaryDeckEditorFileId(
  id: string,
  mapWorktreeId: (w: string) => string,
  mapPath: (p: string) => string,
  runtimeEnvId?: string | null
): string {
  const parsed = parseOwnedEditorFileId(id)
  if (parsed) {
    const nextWorktreeId = mapWorktreeId(parsed.worktreeId)
    const nextRuntimeKey =
      parsed.runtimeKey === 'local' && runtimeEnvId ? runtimeEnvId : parsed.runtimeKey
    const nextFilePath = mapPath(parsed.filePath)
    return nextWorktreeId === parsed.worktreeId &&
      nextRuntimeKey === parsed.runtimeKey &&
      nextFilePath === parsed.filePath
      ? id
      : ownedEditorFileId(nextFilePath, nextWorktreeId, nextRuntimeKey)
  }
  return mapPath(id)
}

function collectLayoutGroupIds(
  node: PersistedTabGroupLayoutNode | undefined,
  into = new Set<string>()
): Set<string> {
  if (node?.type === 'leaf') {
    into.add(node.groupId)
  } else if (node) {
    collectLayoutGroupIds(node.first, into)
    collectLayoutGroupIds(node.second, into)
  }
  return into
}

function foldOrphanDeckGroups(deck: AuxiliaryEditorDeckRecord): AuxiliaryEditorDeckRecord {
  let groupsMap = deck.deckGroupsByWorkspace
  let tabsMap = deck.deckTabsByWorkspace
  let activeGroupMap = deck.deckActiveGroupByWorkspace
  let layoutsMap = deck.deckLayoutsByWorkspace
  for (const [wk, groups] of Object.entries(deck.deckGroupsByWorkspace)) {
    const layout = layoutsMap[wk]
    if (!layout || groups.length === 0) {
      continue
    }
    const inLayout = collectLayoutGroupIds(layout)
    const orphans = groups.filter((g) => !inLayout.has(g.id))
    if (orphans.length === 0) {
      continue
    }
    const activeGroupId = activeGroupMap[wk]
    const target =
      groups.find((g) => g.id === activeGroupId && inLayout.has(g.id)) ??
      groups.find((g) => inLayout.has(g.id))
    if (!target) {
      layoutsMap = { ...layoutsMap, [wk]: { type: 'leaf', groupId: groups[0].id } }
      continue
    }
    const orphanIds = new Set(orphans.map((g) => g.id))
    const tabOrder = [...new Set([...target.tabOrder, ...orphans.flatMap((g) => g.tabOrder)])]
    groupsMap = {
      ...groupsMap,
      [wk]: groups
        .filter((g) => !orphanIds.has(g.id))
        .map((g) => (g.id === target.id ? { ...g, tabOrder } : g))
    }
    if (activeGroupId && orphanIds.has(activeGroupId)) {
      activeGroupMap = { ...activeGroupMap, [wk]: target.id }
    }
    const tabs = tabsMap[wk]
    if (tabs) {
      tabsMap = {
        ...tabsMap,
        [wk]: tabs.map((t) => (orphanIds.has(t.groupId) ? { ...t, groupId: target.id } : t))
      }
    }
  }
  return groupsMap === deck.deckGroupsByWorkspace && layoutsMap === deck.deckLayoutsByWorkspace
    ? deck
    : {
        ...deck,
        deckGroupsByWorkspace: groupsMap,
        deckTabsByWorkspace: tabsMap,
        deckActiveGroupByWorkspace: activeGroupMap,
        deckLayoutsByWorkspace: layoutsMap
      }
}

export function transformAuxiliaryEditorDeck(
  deck: AuxiliaryEditorDeckRecord,
  m: AuxiliaryEditorDeckMapper
): AuxiliaryEditorDeckRecord | null {
  let changed = false
  const remap = <V>(
    src: Record<string, V>,
    mapVal: (val: V, scoped: boolean) => V,
    mergeCollision?: (destVal: V, movedVal: V) => V
  ): Record<string, V> => {
    const entries = Object.entries(src).map(([k, val]) => {
      const scoped = m.inScope(k)
      return { k, nk: scoped ? m.mapOwnerKey(k) : k, scoped, val }
    })
    // Unmoved keys first so collision handling is independent of src insertion order.
    entries.sort((a, b) => {
      const aMoved = a.nk !== a.k ? 1 : 0
      const bMoved = b.nk !== b.k ? 1 : 0
      return aMoved !== bMoved ? aMoved - bMoved : a.k < b.k ? -1 : a.k > b.k ? 1 : 0
    })
    const res: Record<string, V> = {}
    for (const { k, nk, scoped, val } of entries) {
      const nv = mapVal(val, scoped)
      const collision = Object.hasOwn(res, nk)
      if (nk !== k || collision || !structuralValuesEqual(nv, val)) {
        changed = true
      }
      if (collision && m.mergeDestination) {
        res[nk] = mergeCollision ? mergeCollision(res[nk], nv) : (res[nk] ?? nv)
      } else {
        res[nk] = nv
      }
    }
    return res
  }
  const mapList = <T extends { worktreeId: string }>(
    src: Record<string, T[]>,
    idOf: (item: T) => string,
    mapItem: (item: T) => T
  ) =>
    remap(
      src,
      (list, scoped) =>
        list.map((item) => (scoped || m.inScope(item.worktreeId) ? mapItem(item) : item)),
      (destList, movedList) => {
        const seen = new Set(destList.map(idOf))
        return [...destList, ...movedList.filter((x) => !seen.has(idOf(x)))]
      }
    )
  const mapScalar = (src: Record<string, string | null>) =>
    remap(
      src,
      (id, scoped) => (scoped && id ? m.mapEditorId(id) : id),
      (destId, movedId) => destId ?? movedId
    )
  const base: AuxiliaryEditorDeckRecord = {
    deckOpenFilesByWorkspace: mapList(
      deck.deckOpenFilesByWorkspace,
      (f) => `${f.runtimeEnvironmentId ?? ''}\0${f.filePath}`,
      m.mapFile
    ),
    deckActiveFileByWorkspace: mapScalar(deck.deckActiveFileByWorkspace),
    deckTabsByWorkspace: mapList(
      deck.deckTabsByWorkspace,
      (t) => t.id,
      ({ executionHostId, ...t }) => {
        const nextHost = m.mapTabExecutionHostId
          ? m.mapTabExecutionHostId(executionHostId)
          : executionHostId
        return {
          ...t,
          id: m.mapEditorId(t.id),
          entityId: m.mapEditorId(t.entityId),
          worktreeId: m.mapWorktreeId(t.worktreeId),
          ...(nextHost !== undefined ? { executionHostId: nextHost } : {})
        }
      }
    ),
    deckGroupsByWorkspace: mapList(
      deck.deckGroupsByWorkspace,
      (g) => g.id,
      (g) => ({
        ...g,
        worktreeId: m.mapWorktreeId(g.worktreeId),
        activeTabId: g.activeTabId ? m.mapEditorId(g.activeTabId) : null,
        tabOrder: g.tabOrder.map(m.mapEditorId),
        ...(g.recentTabIds ? { recentTabIds: g.recentTabIds.map(m.mapEditorId) } : {})
      })
    ),
    deckLayoutsByWorkspace: remap(deck.deckLayoutsByWorkspace, (v) => v),
    deckActiveGroupByWorkspace: remap(
      deck.deckActiveGroupByWorkspace,
      (v) => v,
      (destId, movedId) => destId ?? movedId
    )
  }
  const activeTab = deck.deckActiveTabByWorkspace
    ? mapScalar(deck.deckActiveTabByWorkspace)
    : undefined
  if (!changed) {
    return null
  }
  const withActive: AuxiliaryEditorDeckRecord =
    activeTab && Object.keys(activeTab).length > 0
      ? { ...base, deckActiveTabByWorkspace: activeTab }
      : base
  return m.mergeDestination ? foldOrphanDeckGroups(withActive) : withActive
}

export function mapAuxiliaryEditorDecks(
  decks: AuxiliaryEditorDecksBySlot | undefined,
  m: AuxiliaryEditorDeckMapper
): AuxiliaryEditorDecksBySlot | null {
  if (!decks) {
    return null
  }
  let anyChanged = false
  const out = Object.fromEntries(
    Object.entries(decks).map(([slotKey, deck]) => {
      const next = transformAuxiliaryEditorDeck(deck, m)
      anyChanged ||= next !== null
      return [slotKey, next ?? deck]
    })
  )
  return anyChanged ? out : null
}
