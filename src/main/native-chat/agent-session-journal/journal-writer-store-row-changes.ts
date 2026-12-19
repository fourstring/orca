// Publish drafts only after row commit so readers never see changes that can roll back.

import { isDeepStrictEqual } from 'node:util'
import type { UnreadableWithLineage } from '../../runtime/agent-session/records/agent-session-record-lineage'
import { encodeAgentSessionRecord } from '../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  hasInvalidRecordKeysState,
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
import type { AgentSessionBackgroundDiff } from '../../runtime/agent-session/records/agent-session-background-meta'

type KeyedRowWrites = { upsert: [key: string, json: string][]; remove: string[] }
export type AgentSessionUnreadableRecord = UnreadableWithLineage
export type RecordRowWrites = KeyedRowWrites & {
  authoritativeRecords?: boolean
  invalidRecordKeys?: boolean
  replaceUnreadable?: [key: string, entry: AgentSessionUnreadableRecord][]
  unreadableUpsert?: [key: string, entry: AgentSessionUnreadableRecord][]
  unreadableRemove?: string[]
}

export type AgentSessionTabProtectionSnapshot = {
  unreadable: boolean
  protectedTabIds: string[]
  protectedSessionIds: string[]
}

export type AgentSessionStoreRowWrites = {
  records: RecordRowWrites
  operations: KeyedRowWrites
  /** The whole list when it changed, else null. */
  retiredClaimKeys: RetiredAgentSessionClaimKey[] | null
  /** Complete changed index; recorded: false distinguishes a never-recorded index. */
  sessionTabs: {
    recorded: boolean
    tabs: PersistedAgentSessionTab[]
    /** Open chats with no tab; null when unchanged. */
    background: AgentSessionBackgroundDiff | null
    /** The one-time background backfill finished in this write (or authoritative flag in acks). */
    backgroundBackfilled: boolean
    /** When true, `background.add` and `backgroundBackfilled` replace cached state authoritatively. */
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

const retiredClaimKeysChanged = (
  published: readonly RetiredAgentSessionClaimKey[],
  next: readonly RetiredAgentSessionClaimKey[]
): boolean =>
  published.length !== next.length || published.some((entry, index) => entry !== next[index])

/** Diff rows by identity; validate their serialized form with load rules before committing. */
export function agentSessionStoreRowChanges(
  published: AgentSessionStoreState,
  draft: AgentSessionStoreState
): AgentSessionStoreRowWrites | null {
  const records: RecordRowWrites = serializeChangedRows(
    published.records,
    draft.records,
    isReadableAgentSessionStoreRecord,
    encodeAgentSessionRecord
  )
  const operations = serializeChangedRows(
    published.operations,
    draft.operations,
    isReadableAgentSessionStoreOperation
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
  const unreadableUpsert: [string, AgentSessionUnreadableRecord][] = []
  if (published.unreadableRecords !== draft.unreadableRecords) {
    const removed = [...published.unreadableRecords.keys()].filter(
      (id) => !draft.unreadableRecords.has(id)
    )
    if (removed.length) {
      records.unreadableRemove = removed
    }
    for (const [key, entry] of draft.unreadableRecords) {
      const prior = published.unreadableRecords.get(key)
      if (prior !== entry && !isDeepStrictEqual(prior, entry)) {
        unreadableUpsert.push([key, entry])
      }
    }
  }
  const unreadableKeys = new Set(unreadableUpsert.map(([key]) => key))
  if (unreadableKeys.size > 0 && records.remove.length > 0) {
    records.remove = records.remove.filter((key) => !unreadableKeys.has(key))
  }
  if (hasInvalidRecordKeysState(published) !== hasInvalidRecordKeysState(draft)) {
    records.invalidRecordKeys = hasInvalidRecordKeysState(draft)
  }
  const changed =
    records.invalidRecordKeys !== undefined ||
    records.upsert.length > 0 ||
    records.remove.length > 0 ||
    records.unreadableRemove !== undefined ||
    unreadableUpsert.length > 0 ||
    operations.upsert.length > 0 ||
    operations.remove.length > 0 ||
    retiredClaimKeys !== null ||
    tabsChanged
  if (!changed) {
    return null
  }
  return {
    records: unreadableUpsert.length > 0 ? { ...records, unreadableUpsert } : records,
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
          protection: readSessionTabProtectionSnapshot(draft)
        }
      : null
  }
}

function changedBackground(
  published: AgentSessionTabTable | null,
  next: AgentSessionTabTable | null
): AgentSessionBackgroundDiff | null {
  const add = (next?.backgroundSessionIds() ?? []).filter((id) => !published?.isInBackground(id))
  const remove = (published?.backgroundSessionIds() ?? []).filter((id) => !next?.isInBackground(id))
  return add.length > 0 || remove.length > 0 ? { add, remove } : null
}

const setsEqual = (left: ReadonlySet<string>, right: ReadonlySet<string>): boolean =>
  left.size === right.size && left.isSubsetOf(right)

export const readSessionTabProtectionSnapshot = (
  state: AgentSessionStoreState
): AgentSessionTabProtectionSnapshot => ({
  unreadable: hasUnreadableSessionTabsState(state),
  protectedTabIds: [...protectedSessionTabIds(state)].sort(),
  protectedSessionIds: [...protectedSessionIds(state)].sort()
})

export function authoritativeSessionTabsAck(tabsLoad: {
  sessionTabs: AgentSessionTabTable | null
  background: { ids: readonly string[]; backfilled: boolean }
  hasUnreadableEntries: boolean
  protectedTabIds: ReadonlySet<string>
  protectedSessionIds: ReadonlySet<string>
}): NonNullable<AgentSessionStoreRowWrites['sessionTabs']> {
  const bg = tabsLoad.sessionTabs
    ? tabsLoad.sessionTabs.backgroundSessionIds()
    : [...tabsLoad.background.ids]
  return {
    recorded: tabsLoad.sessionTabs !== null,
    tabs: (tabsLoad.sessionTabs?.entries() ?? []).map(([tabId, sessionId]) => ({
      tabId,
      sessionId
    })),
    background: { add: bg, remove: [] },
    backgroundBackfilled:
      tabsLoad.sessionTabs?.backgroundBackfilled ?? tabsLoad.background.backfilled,
    authoritativeBackground: true,
    protection: {
      unreadable: tabsLoad.hasUnreadableEntries,
      protectedTabIds: [...tabsLoad.protectedTabIds].sort(),
      protectedSessionIds: [...tabsLoad.protectedSessionIds].sort()
    }
  }
}

export const sessionTabProtectionDiffers = (
  before: AgentSessionStoreState,
  after: AgentSessionStoreState
): boolean =>
  hasUnreadableSessionTabsState(before) !== hasUnreadableSessionTabsState(after) ||
  !setsEqual(protectedSessionTabIds(before), protectedSessionTabIds(after)) ||
  !setsEqual(protectedSessionIds(before), protectedSessionIds(after))

export const emptyJournalWriterStoreRows = (): AgentSessionStoreRowWrites => ({
  records: { upsert: [], remove: [] },
  operations: { upsert: [], remove: [] },
  retiredClaimKeys: null,
  sessionTabs: null
})

export function buildAcknowledgedStoreRows(args: {
  writes: AgentSessionStoreRowWrites
  draft: AgentSessionStoreState
  touchedOperationsRemove: readonly string[]
  recordIds: readonly string[]
  operationKeys: readonly string[]
  authoritativeSessionTabs: AgentSessionStoreRowWrites['sessionTabs']
}): AgentSessionStoreRowWrites {
  const { writes, draft, touchedOperationsRemove, recordIds, operationKeys } = args
  const acknowledged: AgentSessionStoreRowWrites = {
    ...writes,
    records: {
      upsert: [...writes.records.upsert],
      remove: [...writes.records.remove],
      ...(draft.unreadableRecords.size ? { unreadableUpsert: [...draft.unreadableRecords] } : {})
    },
    operations: {
      upsert: [...writes.operations.upsert],
      remove: [...writes.operations.remove, ...touchedOperationsRemove].filter(
        (key) => !writes.operations.upsert.some(([id]) => id === key)
      )
    },
    sessionTabs: args.authoritativeSessionTabs
  }
  const alreadyWritten = new Set([
    ...writes.records.upsert.map(([id]) => id),
    ...writes.records.remove
  ])
  for (const id of recordIds) {
    if (alreadyWritten.has(id)) {
      continue
    }
    const record = draft.records.get(id)
    if (record) {
      acknowledged.records.upsert.push([id, JSON.stringify(encodeAgentSessionRecord(record))])
      alreadyWritten.add(id)
    } else if (!draft.unreadableRecords.has(id)) {
      acknowledged.records.remove.push(id)
      alreadyWritten.add(id)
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
