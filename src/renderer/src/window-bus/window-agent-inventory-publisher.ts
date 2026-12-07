import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import { liveTabTitleStoreFor } from '@/store/keyed-subscriptions/live-tab-title-store'
import { readRecordChanges } from '@/store/record-transitions/keyed-record-change-reads'
import * as runtimeStatus from '@/store/slices/runtime-status/views/runtime-status-owner'
import * as wsFields from '@/store/workspaces/catalog/workspace-record-fields'
import * as activityProj from '@/components/activity/threads/activity-thread-projection'
import * as activityFeed from '@/components/activity/threads/activity-thread-change-feed'
import { selectSendApprovalGuardEnvironmentIds } from '@/runtime/hosts/capabilities/send-approval-guard-hosts'
import * as chatNameObs from '@/runtime/native-chat/naming/structured-chat-name-observation'
import { chatPaneKey } from '../../../shared/agent-session/view/structured-agent-session-projection'
import { isStructuredTab } from '../../../shared/agent-session/view/structured-agent-session-tab'
import type { GlobalAgentTargetRecord } from '../../../shared/multi-window/global-agent-directory-types'
import { parsePaneKey } from '../../../shared/workspace-layout/stable-pane-id'
import { registerCrossWindowAgentSelectionDeliveryHandler } from './deliver-cross-window-agent-selection'
import * as dirStore from './global-agent-directory-store'
import { registerCrossWindowAgentSelectionLaunchHandler } from './launch-cross-window-agent-with-selection'
import { getDefaultWindowBusClient, type WindowBusClient } from './window-bus-client'
import { buildWorkspaceAgentTargets } from './workspace-agent-target-projection'

export { buildWorkspaceAgentTargets } from './workspace-agent-target-projection'

const PUBLISH_COALESCE_MS = 250

type KeyedRecord = Readonly<Record<string, unknown>>
type PublishedWorktreeEntry = {
  paneKeys: string[]
  hasChat: boolean
  targets: GlobalAgentTargetRecord[]
}

const isTeammateWorkspace = (worktreeId: string): boolean =>
  worktreeId.startsWith('person:') || worktreeId.startsWith('teammate-view:')

export function startWindowAgentInventoryPublisher(
  options: { client?: WindowBusClient; coalesceMs?: number } = {}
): () => void {
  const { client = getDefaultWindowBusClient(), coalesceMs = PUBLISH_COALESCE_MS } = options
  const byWorktree = new Map<string, PublishedWorktreeEntry>()
  const tabKeysByWorkspace = new Map<string, string[]>()
  const keyToWorktree = new Map<string, string>()
  const dirtyIds = new Set<string>()
  let needsFullResync = true
  let lastInputs: ReturnType<typeof activityProj.getActivityThreadInputs> | null = null
  let watchedStatuses: AppState['agentStatusByPaneKey'] | null = null
  let stopStatuses = (): void => {}
  let lastPublished: GlobalAgentTargetRecord[] = []
  let hasPublished = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let flushing = false
  let stopped = false

  const scheduleFlush = (): void => {
    if (!stopped && !flushing && timer === null) {
      timer = setTimeout(() => {
        timer = null
        if (!stopped) {
          flush()
        }
      }, coalesceMs)
    }
  }
  const requestResync = (): void => {
    needsFullResync = true
    scheduleFlush()
  }

  const dropWorkspaceTabKeys = (id: string): void => {
    tabKeysByWorkspace
      .get(id)
      ?.forEach((k) => keyToWorktree.get(k) === id && keyToWorktree.delete(k))
    tabKeysByWorkspace.delete(id)
  }

  // Eagerly add new tab/chat-pane -> workspace keys on WT_KEYS deltas (own and viewed teammate workspaces)
  // while pruning stale own keys in flush() so same-tick TAB_KEYS/title deltas resolve in O(1).
  const syncWorkspaceTabKeys = (state: AppState, id: string, mode: 'eager' | 'replace'): void => {
    const keys: string[] = []
    for (const tab of state.tabsByWorktree[id] ?? []) {
      keys.push(tab.id)
    }
    for (const tab of state.unifiedTabsByWorktree[id] ?? []) {
      keys.push(tab.id)
      if (isStructuredTab(tab)) {
        keys.push(chatPaneKey(tab.entityId))
      }
    }
    if (mode === 'replace') {
      dropWorkspaceTabKeys(id)
      if (keys.length === 0) {
        return
      }
      keys.forEach((k) => keyToWorktree.set(k, id))
      tabKeysByWorkspace.set(id, keys)
      return
    }
    if (keys.length === 0) {
      if (isTeammateWorkspace(id)) {
        dropWorkspaceTabKeys(id)
      }
      return
    }
    const merged = new Set(tabKeysByWorkspace.get(id) ?? [])
    keys.forEach((k) => {
      merged.add(k)
      keyToWorktree.set(k, id)
    })
    tabKeysByWorkspace.set(id, Array.from(merged))
  }

  const dropPublishedWorktree = (id: string): void => {
    byWorktree
      .get(id)
      ?.paneKeys.forEach((pk) => keyToWorktree.get(pk) === id && keyToWorktree.delete(pk))
    byWorktree.delete(id)
  }

  const dirty = (keys: Iterable<string>, resolve?: (key: string) => string | undefined): void => {
    let changed = false
    for (const key of keys) {
      const id = resolve ? resolve(key) : key
      if (id) {
        if (!isTeammateWorkspace(id)) {
          dirtyIds.add(id)
          changed = true
        }
      } else if (resolve) {
        needsFullResync = true
        changed = true
      }
    }
    if (changed) {
      scheduleFlush()
    }
  }

  const tabToId = (id: string): string | undefined => keyToWorktree.get(id)
  const markPanes = (paneKeys: ReadonlySet<string> | null): void =>
    paneKeys === null
      ? requestResync()
      : dirty(paneKeys, (pk) => {
          const tabId = parsePaneKey(pk)?.tabId
          return (
            keyToWorktree.get(pk) ??
            (tabId ? keyToWorktree.get(tabId) : undefined) ??
            activityFeed.readActivityThread('all', pk)?.worktree.id ??
            useAppStore.getState().agentStatusByPaneKey.get(pk)?.worktreeId
          )
        })

  const watchStatuses = (next: AppState['agentStatusByPaneKey']): void => {
    if (!watchedStatuses?.sharesOwner(next)) {
      stopStatuses()
      watchedStatuses = next
      stopStatuses = next.subscribeChanges(markPanes)
      needsFullResync = true
    }
  }

  const flush = (): void => {
    clearTimeout(timer ?? undefined)
    timer = null
    flushing = true
    try {
      const nextInputs = activityProj.getActivityThreadInputs('all')
      if (nextInputs !== lastInputs) {
        lastInputs = nextInputs
        activityProj.readActivityThreadSnapshot('all', nextInputs)
      }
      const state = useAppStore.getState()
      watchStatuses(state.agentStatusByPaneKey)
      const chatNames = chatNameObs.getStructuredChatTabNames()
      const guardHosts = selectSendApprovalGuardEnvironmentIds(runtimeStatus.readRuntimeStatuses())
      const now = Date.now()
      const batch = needsFullResync
        ? new Set([
            ...Object.keys(state.tabsByWorktree).filter((id) => !isTeammateWorkspace(id)),
            ...Object.keys(state.unifiedTabsByWorktree).filter((id) => !isTeammateWorkspace(id))
          ])
        : new Set(dirtyIds)
      if (needsFullResync) {
        Array.from(tabKeysByWorkspace.keys()).forEach(
          (id) => !batch.has(id) && dropWorkspaceTabKeys(id)
        )
        Array.from(byWorktree.keys()).forEach((id) => !batch.has(id) && dropPublishedWorktree(id))
      }
      needsFullResync = false
      dirtyIds.clear()
      for (const id of batch) {
        dropPublishedWorktree(id)
        syncWorkspaceTabKeys(state, id, 'replace')
        const termTabs = isTeammateWorkspace(id) ? [] : (state.tabsByWorktree[id] ?? [])
        const unifiedTabs = isTeammateWorkspace(id) ? [] : (state.unifiedTabsByWorktree[id] ?? [])
        if (termTabs.length === 0 && unifiedTabs.length === 0) {
          continue
        }
        const targets = buildWorkspaceAgentTargets(
          state,
          id,
          client.windowId,
          chatNames,
          now,
          guardHosts
        )
        const paneKeys = targets.map((t) => t.targetKey.slice(client.windowId.length + 1))
        paneKeys.forEach((pk) => keyToWorktree.set(pk, id))
        byWorktree.set(id, { paneKeys, hasChat: unifiedTabs.some(isStructuredTab), targets })
      }
      const nextTargets = [...byWorktree.values()]
        .flatMap((e) => e.targets)
        .sort(dirStore.compareGlobalAgentTargets)
      if (!hasPublished || !dirStore.sameGlobalAgentTargetLists(lastPublished, nextTargets)) {
        lastPublished = nextTargets
        hasPublished = true
        const ns = dirStore.AGENT_DIRECTORY_RPC_NAMESPACE
        void client
          .callWindowRpc({ kind: 'main' }, ns, 'publishInventory', [nextTargets])
          .catch(() => undefined)
      }
    } finally {
      flushing = false
    }
  }

  const diffWorktreeRecord = (state: AppState, next: KeyedRecord, prev: KeyedRecord): void => {
    const changes = next !== prev ? readRecordChanges(next, prev) : null
    if (!changes) {
      return
    }
    if (changes.kind !== 'addressed') {
      requestResync()
      return
    }
    changes.keys.forEach((id) => syncWorkspaceTabKeys(state, id, 'eager'))
    dirty(changes.keys)
  }

  const diffTabRecord = (next: KeyedRecord, prev: KeyedRecord): void => {
    const changes = next !== prev ? readRecordChanges(next, prev) : null
    if (!changes) {
      return
    }
    if (changes.kind !== 'addressed') {
      requestResync()
      return
    }
    const relevant = Array.from(changes.keys).filter(
      (id) => Object.hasOwn(next, id) || keyToWorktree.has(id)
    )
    if (relevant.length > 0) {
      dirty(relevant, tabToId)
    }
  }

  const markMatching = (pred: (e: PublishedWorktreeEntry) => boolean): void =>
    dirty([...byWorktree.entries()].flatMap(([id, e]) => (pred(e) ? [id] : [])))

  const titleStore = liveTabTitleStoreFor(useAppStore)
  const stops = [
    registerCrossWindowAgentSelectionDeliveryHandler(options.client),
    registerCrossWindowAgentSelectionLaunchHandler(options.client),
    activityFeed.subscribeActivityThreadChanges('all', markPanes),
    activityProj.subscribeActivityThreads(
      'all',
      () => activityProj.getActivityThreadInputs('all') !== lastInputs && scheduleFlush()
    ),
    titleStore.subscribeAny((ids, source) => {
      if (ids === null) {
        requestResync()
      } else {
        const list = source === 'live' ? ids : Array.from(ids).filter((id) => keyToWorktree.has(id))
        dirty(list, tabToId)
      }
    }),
    chatNameObs.subscribeStructuredChatTabNames(() => markMatching((e) => e.hasChat)),
    runtimeStatus.subscribeAppStoreWithStatuses((next, prev, statuses, prevStatuses) => {
      diffWorktreeRecord(next, next.tabsByWorktree, prev.tabsByWorktree)
      diffWorktreeRecord(next, next.unifiedTabsByWorktree, prev.unifiedTabsByWorktree)
      diffTabRecord(next.ptyIdsByTabId, prev.ptyIdsByTabId)
      diffTabRecord(next.terminalLayoutsByTabId, prev.terminalLayoutsByTabId)
      diffTabRecord(next.runtimePaneTitlesByTabId, prev.runtimePaneTitlesByTabId)
      if (next.agentStatusByPaneKey !== prev.agentStatusByPaneKey) {
        watchStatuses(next.agentStatusByPaneKey)
        scheduleFlush()
      }
      const guardChanged =
        statuses !== prevStatuses &&
        selectSendApprovalGuardEnvironmentIds(statuses) !==
          selectSendApprovalGuardEnvironmentIds(prevStatuses)
      const { selectWorktreesByRepo: wt, selectFolderWorkspaces: fw } = wsFields
      if (
        guardChanged ||
        wt(next) !== wt(prev) ||
        fw(next) !== fw(prev) ||
        next.repos !== prev.repos
      ) {
        markMatching((e) => e.targets.length > 0)
      }
    })
  ]

  flush()

  return () => {
    stopped = true
    clearTimeout(timer ?? undefined)
    timer = null
    stops.forEach((stop) => stop())
    stopStatuses()
    ;[byWorktree, tabKeysByWorkspace, keyToWorktree, dirtyIds].forEach((c) => c.clear())
  }
}
