// Publish drafts only after row commit so readers never see changes that can roll back.

import { encodeAgentSessionRecord } from '../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  hasUnreadableSessionTabsState,
  protectedSessionIds,
  protectedSessionTabIds
} from '../../runtime/agent-session/records/agent-session-records-changed'
import type {
  AgentSessionStoreState,
  RetiredAgentSessionClaimKey
} from '../../runtime/agent-session/records/agent-session-store-state'
import {
  isReadableAgentSessionStoreOperation,
  isReadableAgentSessionStoreRecord,
  isReadableAgentSessionStoreTab,
  isReadableRetiredAgentSessionClaimKey
} from '../../runtime/agent-session/records/agent-session-store-row-rules'
import type {
  AgentSessionTabTable,
  PersistedAgentSessionTab
} from '../../runtime/agent-session/records/agent-session-tab-table'

type KeyedRowWrites = { upsert: [key: string, json: string][]; remove: string[] }

export type AgentSessionTabProtectionSnapshot = {
  unreadable: boolean
  protectedTabIds: string[]
  protectedSessionIds: string[]
}

export type AgentSessionStoreRowWrites = {
  records: KeyedRowWrites
  operations: KeyedRowWrites
  /** The whole list when it changed, else null. */
  retiredClaimKeys: RetiredAgentSessionClaimKey[] | null
  /** Complete changed index; recorded: false distinguishes a never-recorded index. */
  sessionTabs: {
    recorded: boolean
    tabs: PersistedAgentSessionTab[]
    /** Open chats with no tab; null when unchanged. */
    background: string[] | null
    /** The one-time background backfill finished in this write (or authoritative flag in acks). */
    backgroundBackfilled: boolean
    /** When true, `background` and `backgroundBackfilled` replace cached state authoritatively. */
    authoritativeBackground?: boolean
    /** Authoritative unreadable/protected tab metadata observed by the writer. */
    protection?: AgentSessionTabProtectionSnapshot
  } | null
}

/** A row as a load parses it back: JSON drops `undefined` members that an in-memory check sees. */
function serializeChangedRows<V>(
  published: ReadonlyMap<string, V>,
  next: ReadonlyMap<string, V>,
  readable: (key: string, written: unknown) => boolean,
  stored: (value: V) => unknown = (value) => value
): KeyedRowWrites {
  const writes: KeyedRowWrites = { upsert: [], remove: [] }
  let added = 0
  for (const [key, value] of next) {
    const prior = published.get(key)
    if (prior === value) {
      continue
    }
    const json = JSON.stringify(stored(value))
    if (json === undefined || !readable(key, JSON.parse(json))) {
      throw new Error('agent_session_store_write_invalid')
    }
    writes.upsert.push([key, json])
    added += prior === undefined && !published.has(key) ? 1 : 0
  }
  // Only a size mismatch can hide a removal, so the common write never walks the published rows.
  if (published.size + added !== next.size) {
    for (const key of published.keys()) {
      if (!next.has(key)) {
        writes.remove.push(key)
      }
    }
  }
  return writes
}

function retiredClaimKeysChanged(
  published: readonly RetiredAgentSessionClaimKey[],
  next: readonly RetiredAgentSessionClaimKey[]
): boolean {
  return published.length !== next.length || published.some((entry, index) => entry !== next[index])
}

/** Diff rows by identity; validate their serialized form with load rules before committing. */
export function agentSessionStoreRowChanges(
  published: AgentSessionStoreState,
  draft: AgentSessionStoreState
): AgentSessionStoreRowWrites | null {
  const records = serializeChangedRows(
    published.records,
    draft.records,
    (sessionId, written) => isReadableAgentSessionStoreRecord(sessionId, written),
    encodeAgentSessionRecord
  )
  const operations = serializeChangedRows(published.operations, draft.operations, (key, written) =>
    isReadableAgentSessionStoreOperation(key, written)
  )
  const retiredClaimKeys = retiredClaimKeysChanged(
    published.retiredClaimKeys,
    draft.retiredClaimKeys
  )
    ? draft.retiredClaimKeys
    : null
  if (
    retiredClaimKeys &&
    (!retiredClaimKeys.every((entry) =>
      isReadableRetiredAgentSessionClaimKey(JSON.parse(JSON.stringify(entry)))
    ) ||
      new Set(retiredClaimKeys.map((entry) => entry.keyId)).size !== retiredClaimKeys.length)
  ) {
    throw new Error('agent_session_store_write_invalid')
  }
  // The same table object is unchanged: comparing it would walk every tab on each write.
  const tabsChanged =
    (published.sessionTabs && draft.sessionTabs
      ? published.sessionTabs !== draft.sessionTabs &&
        !published.sessionTabs.equals(draft.sessionTabs)
      : published.sessionTabs !== draft.sessionTabs) ||
    sessionTabProtectionDiffers(published, draft)
  const tabs = tabsChanged
    ? (draft.sessionTabs?.entries() ?? []).map(([tabId, sessionId]) => ({ tabId, sessionId }))
    : []
  if (!tabs.every(isReadableAgentSessionStoreTab)) {
    throw new Error('agent_session_store_write_invalid')
  }
  const changed =
    records.upsert.length > 0 ||
    records.remove.length > 0 ||
    operations.upsert.length > 0 ||
    operations.remove.length > 0 ||
    retiredClaimKeys !== null ||
    tabsChanged
  if (!changed) {
    return null
  }
  const protection = tabsChanged ? readSessionTabProtectionSnapshot(draft) : undefined
  return {
    records,
    operations,
    retiredClaimKeys,
    sessionTabs: tabsChanged
      ? {
          recorded: draft.sessionTabs !== null,
          tabs,
          background: changedBackground(published.sessionTabs, draft.sessionTabs),
          backgroundBackfilled:
            (draft.sessionTabs?.backgroundBackfilled ?? false) &&
            !(published.sessionTabs?.backgroundBackfilled ?? false),
          ...(protection ? { protection } : {})
        }
      : null
  }
}

function changedBackground(
  published: AgentSessionTabTable | null,
  next: AgentSessionTabTable | null
): string[] | null {
  const before = published?.backgroundSessionIds() ?? []
  const after = next?.backgroundSessionIds() ?? []
  return before.length === after.length && before.every((id, index) => id === after[index])
    ? null
    : after
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) {
    return false
  }
  for (const item of left) {
    if (!right.has(item)) {
      return false
    }
  }
  return true
}

export function readSessionTabProtectionSnapshot(
  state: AgentSessionStoreState
): AgentSessionTabProtectionSnapshot | undefined {
  const unreadable = hasUnreadableSessionTabsState(state)
  const tabs = protectedSessionTabIds(state)
  const sessions = protectedSessionIds(state)
  if (!unreadable && tabs.size === 0 && sessions.size === 0) {
    return undefined
  }
  return {
    unreadable,
    protectedTabIds: [...tabs].sort(),
    protectedSessionIds: [...sessions].sort()
  }
}

export function sessionTabProtectionDiffers(
  before: AgentSessionStoreState,
  after: AgentSessionStoreState
): boolean {
  return (
    hasUnreadableSessionTabsState(before) !== hasUnreadableSessionTabsState(after) ||
    !setsEqual(protectedSessionTabIds(before), protectedSessionTabIds(after)) ||
    !setsEqual(protectedSessionIds(before), protectedSessionIds(after))
  )
}

export function emptyJournalWriterStoreRows(): AgentSessionStoreRowWrites {
  return {
    records: { upsert: [], remove: [] },
    operations: { upsert: [], remove: [] },
    retiredClaimKeys: null,
    sessionTabs: null
  }
}

export function buildAcknowledgedStoreRows(args: {
  writes: AgentSessionStoreRowWrites
  draft: AgentSessionStoreState
  touchedOperationsRemove: readonly string[]
  recordIds: readonly string[]
  operationKeys: readonly string[]
  tabProtection: AgentSessionTabProtectionSnapshot | undefined
}): AgentSessionStoreRowWrites {
  const { writes, draft, touchedOperationsRemove, recordIds, operationKeys, tabProtection } = args
  const acknowledged: AgentSessionStoreRowWrites = {
    ...writes,
    records: { upsert: [...writes.records.upsert], remove: [...writes.records.remove] },
    operations: {
      upsert: [...writes.operations.upsert],
      remove: [...writes.operations.remove, ...touchedOperationsRemove].filter(
        (key) => !writes.operations.upsert.some(([id]) => id === key)
      )
    }
  }
  const baseSessionTabs =
    acknowledged.sessionTabs ??
    (tabProtection
      ? {
          recorded: draft.sessionTabs !== null,
          tabs: (draft.sessionTabs?.entries() ?? []).map(([tabId, sessionId]) => ({
            tabId,
            sessionId
          })),
          background: null,
          backgroundBackfilled: false
        }
      : null)
  if (baseSessionTabs !== null) {
    acknowledged.sessionTabs = {
      ...baseSessionTabs,
      background: draft.sessionTabs?.backgroundSessionIds() ?? [],
      backgroundBackfilled: draft.sessionTabs?.backgroundBackfilled ?? false,
      authoritativeBackground: true,
      ...(tabProtection ? { protection: tabProtection } : {})
    }
  }
  for (const id of recordIds) {
    if (acknowledged.records.upsert.some(([key]) => key === id)) {
      continue
    }
    const record = draft.records.get(id)
    if (record) {
      acknowledged.records.upsert.push([id, JSON.stringify(encodeAgentSessionRecord(record))])
    } else if (!draft.unreadableRecords.has(id)) {
      acknowledged.records.remove.push(id)
    }
  }
  for (const key of operationKeys) {
    if (acknowledged.operations.upsert.some(([id]) => id === key)) {
      continue
    }
    const row = draft.operations.get(key)
    if (row) {
      acknowledged.operations.upsert.push([key, JSON.stringify(row)])
    } else {
      acknowledged.operations.remove.push(key)
    }
  }
  return acknowledged
}
