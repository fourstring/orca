import { create } from 'zustand'
import { structuralValuesEqual } from '../../../shared/collections/structural-value-equality'
import type {
  GlobalAgentActivityState,
  GlobalAgentKind,
  GlobalAgentTargetRecord
} from '../../../shared/multi-window/global-agent-directory-types'
import { isOrcaWindowId } from '../../../shared/multi-window/window-descriptor-types'
import { callWindowRpc, subscribeWindowEvent, type WindowBusClient } from './window-bus-client'

export const AGENT_DIRECTORY_RPC_NAMESPACE = 'agentDirectory'
export const AGENT_DIRECTORY_UPDATED_TOPIC = 'agentDirectory.updated'

export type GlobalAgentDirectorySnapshot = {
  readonly targets: readonly GlobalAgentTargetRecord[]
  readonly updatedAt: number
}

export type GlobalAgentDirectoryState = {
  targets: readonly GlobalAgentTargetRecord[]
  updatedAt: number
  hydrated: boolean
  applyDirectorySnapshot: (
    snapshot: GlobalAgentDirectorySnapshot | readonly GlobalAgentTargetRecord[]
  ) => void
  resetDirectory: () => void
}

const EMPTY_TARGETS: readonly GlobalAgentTargetRecord[] = []

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null
const isGlobalAgentKind = (value: unknown): value is GlobalAgentKind =>
  value === 'tui-terminal' || value === 'structured-chat'
const isGlobalAgentActivityState = (value: unknown): value is GlobalAgentActivityState =>
  value === 'idle' ||
  value === 'working' ||
  value === 'waiting' ||
  value === 'blocked' ||
  value === 'exited'
const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string'

export function isGlobalAgentTargetRecord(value: unknown): value is GlobalAgentTargetRecord {
  if (!isRecord(value)) {
    return false
  }
  return (
    typeof value.targetKey === 'string' &&
    value.targetKey.length > 0 &&
    isOrcaWindowId(value.hostWindowId) &&
    typeof value.worktreeId === 'string' &&
    value.worktreeId.length > 0 &&
    typeof value.workspaceLabel === 'string' &&
    isNullableString(value.branchName) &&
    isNullableString(value.executionHostId) &&
    isGlobalAgentKind(value.kind) &&
    typeof value.agentId === 'string' &&
    value.agentId.length > 0 &&
    typeof value.displayTitle === 'string' &&
    typeof value.tabId === 'string' &&
    value.tabId.length > 0 &&
    isNullableString(value.paneId) &&
    isNullableString(value.sessionId) &&
    isGlobalAgentActivityState(value.activityState) &&
    isNullableString(value.inputBlockedReason) &&
    typeof value.lastActiveAt === 'number' &&
    Number.isFinite(value.lastActiveAt)
  )
}

export function parseGlobalAgentDirectoryPayload(
  value: unknown
): GlobalAgentDirectorySnapshot | null {
  if (Array.isArray(value)) {
    return value.every(isGlobalAgentTargetRecord) ? { targets: value, updatedAt: Date.now() } : null
  }
  if (!isRecord(value) || !Array.isArray(value.targets)) {
    return null
  }
  if (!value.targets.every(isGlobalAgentTargetRecord)) {
    return null
  }
  const updatedAt =
    typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : 0
  return { targets: value.targets, updatedAt }
}

export const compareGlobalAgentTargets = (
  a: GlobalAgentTargetRecord,
  b: GlobalAgentTargetRecord
): number =>
  a.lastActiveAt !== b.lastActiveAt
    ? b.lastActiveAt - a.lastActiveAt
    : a.worktreeId.localeCompare(b.worktreeId) || a.targetKey.localeCompare(b.targetKey)

export const sameGlobalAgentTargetLists = (
  a: readonly GlobalAgentTargetRecord[],
  b: readonly GlobalAgentTargetRecord[]
): boolean => structuralValuesEqual(a, b)

export const useGlobalAgentDirectoryStore = create<GlobalAgentDirectoryState>((set, get) => ({
  targets: EMPTY_TARGETS,
  updatedAt: 0,
  hydrated: false,
  applyDirectorySnapshot: (input) => {
    const nextTargets = 'targets' in input ? input.targets : input
    const nextUpdatedAt = 'targets' in input ? input.updatedAt : Date.now()
    const prev = get()
    if (prev.hydrated && sameGlobalAgentTargetLists(prev.targets, nextTargets)) {
      if (nextUpdatedAt !== prev.updatedAt) {
        set({ updatedAt: nextUpdatedAt })
      }
      return
    }
    set({
      targets: nextTargets.length === 0 ? EMPTY_TARGETS : [...nextTargets],
      updatedAt: nextUpdatedAt,
      hydrated: true
    })
  },
  resetDirectory: () => {
    set({ targets: EMPTY_TARGETS, updatedAt: 0, hydrated: false })
  }
}))

// Memoize derived arrays per immutable snapshot so React 19 useSyncExternalStore selectors stay referentially stable.
const runningTargetsCache = new WeakMap<
  readonly GlobalAgentTargetRecord[],
  readonly GlobalAgentTargetRecord[]
>()
const targetsByWorktreeCache = new WeakMap<
  readonly GlobalAgentTargetRecord[],
  Map<string, readonly GlobalAgentTargetRecord[]>
>()
const targetByKeyCache = new WeakMap<
  readonly GlobalAgentTargetRecord[],
  Map<string, GlobalAgentTargetRecord>
>()

export function selectRunningAgentTargets(
  state: Pick<GlobalAgentDirectoryState, 'targets'>
): readonly GlobalAgentTargetRecord[] {
  const { targets } = state
  if (targets.length === 0) {
    return EMPTY_TARGETS
  }
  const cached = runningTargetsCache.get(targets)
  if (cached) {
    return cached
  }
  const hasExited = targets.some((target) => target.activityState === 'exited')
  const running = hasExited
    ? targets.filter((target) => target.activityState !== 'exited')
    : targets
  const result = running.length === 0 ? EMPTY_TARGETS : running
  runningTargetsCache.set(targets, result)
  return result
}

export function selectAgentTargetsForWorkspace(
  state: Pick<GlobalAgentDirectoryState, 'targets'>,
  worktreeId: string | null
): readonly GlobalAgentTargetRecord[] {
  if (!worktreeId || state.targets.length === 0) {
    return EMPTY_TARGETS
  }
  let byWorktree = targetsByWorktreeCache.get(state.targets)
  if (!byWorktree) {
    byWorktree = new Map()
    const buckets = new Map<string, GlobalAgentTargetRecord[]>()
    for (const target of selectRunningAgentTargets(state)) {
      const list = buckets.get(target.worktreeId)
      if (list) {
        list.push(target)
      } else {
        buckets.set(target.worktreeId, [target])
      }
    }
    for (const [id, list] of buckets) {
      byWorktree.set(id, list)
    }
    targetsByWorktreeCache.set(state.targets, byWorktree)
  }
  return byWorktree.get(worktreeId) ?? EMPTY_TARGETS
}

export function selectAgentTargetByKey(
  state: Pick<GlobalAgentDirectoryState, 'targets'>,
  targetKey: string
): GlobalAgentTargetRecord | null {
  if (!targetKey || state.targets.length === 0) {
    return null
  }
  let byKey = targetByKeyCache.get(state.targets)
  if (!byKey) {
    byKey = new Map(state.targets.map((target) => [target.targetKey, target]))
    targetByKeyCache.set(state.targets, byKey)
  }
  return byKey.get(targetKey) ?? null
}

function attachDirectorySubscription(client?: WindowBusClient): () => void {
  let active = true
  let receivedLiveUpdate = false
  const applyPayload = (payload: unknown, live: boolean): void => {
    const parsed = parseGlobalAgentDirectoryPayload(payload)
    if (active && parsed) {
      if (live) {
        receivedLiveUpdate = true
      }
      useGlobalAgentDirectoryStore.getState().applyDirectorySnapshot(parsed)
    }
  }
  const unsubscribe = client
    ? client.subscribeWindowEvent(AGENT_DIRECTORY_UPDATED_TOPIC, (p) => applyPayload(p, true))
    : subscribeWindowEvent(AGENT_DIRECTORY_UPDATED_TOPIC, (p) => applyPayload(p, true))

  const snapshotPromise = client
    ? client.callWindowRpc({ kind: 'main' }, AGENT_DIRECTORY_RPC_NAMESPACE, 'getSnapshot', [])
    : callWindowRpc({ kind: 'main' }, AGENT_DIRECTORY_RPC_NAMESPACE, 'getSnapshot', [])

  void snapshotPromise
    .then((snapshot) => {
      if (!receivedLiveUpdate) {
        applyPayload(snapshot, false)
      }
    })
    .catch(() => undefined)

  return () => {
    active = false
    unsubscribe()
  }
}

let defaultSubscriberCount = 0
let stopDefaultSubscription: (() => void) | null = null

export function subscribeGlobalAgentDirectoryUpdates(client?: WindowBusClient): () => void {
  if (client) {
    return attachDirectorySubscription(client)
  }
  defaultSubscriberCount += 1
  if (defaultSubscriberCount === 1) {
    stopDefaultSubscription = attachDirectorySubscription()
  }
  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    defaultSubscriberCount = Math.max(0, defaultSubscriberCount - 1)
    if (defaultSubscriberCount === 0) {
      stopDefaultSubscription?.()
      stopDefaultSubscription = null
    }
  }
}
