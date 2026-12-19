import { decodePersistedAgentSessionRecord } from '../../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import { isDeepStrictEqual } from 'node:util'
import { sessionCrewChanges } from '../../orchestration/crew/crew-changes'
import { agentSessionTabTableFromStored } from './agent-session-tab-table'
import {
  applyAgentSessionStoreCommand,
  type AgentSessionStoreCommand
} from './agent-session-store-command'
import { attributeAgentSessionRuntime } from './agent-session-runtime-attribution'
import {
  agentSessionStoreRowChanges,
  readSessionTabProtectionSnapshot,
  type AgentSessionStoreRowWrites
} from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import type { AgentSessionStoreState } from './agent-session-store-state'
import { changesAgentSenderIdentity } from './agent-session-sender-identity-revision'
import { markStoreStateUnparseableClearPredecessors } from './agent-session-record-lineage'
import {
  preserveInvalidRecordKeysState,
  preserveUnreadableSessionTabsState,
  replaceSessionTabProtectionState,
  setInvalidRecordKeysState
} from './agent-session-records-changed'
import {
  isReadableAgentSessionStoreOperation,
  isReadableAgentSessionStoreRecord
} from './agent-session-store-row-rules'

function applyUnreadableRows(
  state: AgentSessionStoreState,
  records: AgentSessionStoreRowWrites['records']
): void {
  if (records.invalidRecordKeys !== undefined) {
    setInvalidRecordKeysState(state, records.invalidRecordKeys)
  }
  let next = records.replaceUnreadable && new Map(records.replaceUnreadable)
  next?.forEach((_entry, id) => state.records.delete(id))
  for (const id of [
    ...records.remove,
    ...(records.unreadableRemove ?? []),
    ...records.upsert.map(([key]) => key)
  ]) {
    if ((next ?? state.unreadableRecords).has(id)) {
      next ??= new Map(state.unreadableRecords)
      next.delete(id)
    }
  }
  for (const [id, entry] of records.unreadableUpsert ?? []) {
    next ??= new Map(state.unreadableRecords)
    state.records.delete(id)
    next.set(id, entry)
  }
  if (next) {
    state.unreadableRecords = next
    markStoreStateUnparseableClearPredecessors(state)
  }
}

/** Acknowledgements preserve the writer's installed lease and explicit recovery verdicts. */
export function applyAgentSessionStoreCacheRows(
  draft: AgentSessionStoreState,
  writes: AgentSessionStoreRowWrites
): void {
  if (writes.records.authoritativeRecords) {
    draft.records.clear()
  }
  for (const [id, json] of writes.records.upsert) {
    const saved: unknown = JSON.parse(json)
    if (!isReadableAgentSessionStoreRecord(id, saved)) {
      throw new Error('the writer returned an unreadable record')
    }
    draft.records.set(id, decodePersistedAgentSessionRecord(saved).record)
  }
  writes.records.remove.forEach((id) => draft.records.delete(id))
  applyUnreadableRows(draft, writes.records)
  for (const [key, json] of writes.operations.upsert) {
    const saved: unknown = JSON.parse(json)
    if (!isReadableAgentSessionStoreOperation(key, saved)) {
      throw new Error('the writer returned an unreadable operation')
    }
    draft.operations.set(key, saved)
  }
  writes.operations.remove.forEach((key) => draft.operations.delete(key))
  if (writes.retiredClaimKeys !== null) {
    draft.retiredClaimKeys = writes.retiredClaimKeys
  }
  if (writes.sessionTabs !== null) {
    const {
      authoritativeBackground,
      background,
      backgroundBackfilled,
      recorded,
      tabs,
      protection
    } = writes.sessionTabs
    const fallback = authoritativeBackground ? null : draft.sessionTabs
    if (recorded) {
      const backgroundIds = new Set(fallback?.backgroundSessionIds() ?? [])
      background?.remove.forEach((id) => backgroundIds.delete(id))
      background?.add.forEach((id) => backgroundIds.add(id))
      draft.sessionTabs = agentSessionTabTableFromStored(
        tabs.map(({ tabId, sessionId }) => [tabId, sessionId]),
        {
          ids: [...backgroundIds],
          backfilled: backgroundBackfilled || (fallback?.backgroundBackfilled ?? false)
        }
      )
    } else {
      draft.sessionTabs = null
    }
    if (protection !== undefined) {
      replaceSessionTabProtectionState(draft, protection)
    } else {
      preserveUnreadableSessionTabsState(draft, draft)
    }
  }
}

/** Unreadable rows are derived at load and never written, so the draft shares them. */
export const copyAgentSessionStoreCache = (state: AgentSessionStoreState): AgentSessionStoreState =>
  preserveInvalidRecordKeysState(state, {
    ...state,
    records: new Map(state.records),
    operations: new Map(state.operations),
    retiredClaimKeys: [...state.retiredClaimKeys],
    sessionTabs: state.sessionTabs?.clone() ?? null
  })

function dedupeUnchangedEntries<T>(before: ReadonlyMap<string, T>, next: Map<string, T>): boolean {
  let changed = next.size !== before.size
  for (const [id, row] of next) {
    const prior = before.get(id)
    if (prior && isDeepStrictEqual(prior, row)) {
      next.set(id, prior)
    } else {
      changed = true
    }
  }
  return changed
}

/** Decode every acknowledgement before atomically adopting only its keys. */
export function prepareAgentSessionStoreCachePatch(
  published: AgentSessionStoreState,
  acknowledgements: readonly AgentSessionStoreRowWrites[]
) {
  const recordIds = new Set<string>()
  const operationKeys = new Set<string>()
  for (const rows of acknowledgements) {
    if (rows.records.authoritativeRecords) {
      published.records.forEach((_entry, id) => recordIds.add(id))
    }
    if (rows.records.replaceUnreadable) {
      published.unreadableRecords.forEach((_entry, id) => recordIds.add(id))
      rows.records.replaceUnreadable.forEach(([id]) => recordIds.add(id))
    }
    rows.records.upsert.forEach(([id]) => recordIds.add(id))
    rows.records.remove.forEach((id) => recordIds.add(id))
    rows.records.unreadableRemove?.forEach((id) => recordIds.add(id))
    rows.records.unreadableUpsert?.forEach(([id]) => recordIds.add(id))
    rows.operations.upsert.forEach(([key]) => operationKeys.add(key))
    rows.operations.remove.forEach((key) => operationKeys.add(key))
  }
  const pick = <T>(source: ReadonlyMap<string, T>, keys: Iterable<string>) =>
    new Map([...keys].flatMap((k) => (source.has(k) ? [[k, source.get(k)!] as const] : [])))
  const before: AgentSessionStoreState = {
    ...published,
    records: pick(published.records, recordIds),
    operations: pick(published.operations, operationKeys)
  }
  const next = {
    ...before,
    records: new Map(before.records),
    operations: new Map(before.operations)
  }
  acknowledgements.forEach((rows) => applyAgentSessionStoreCacheRows(next, rows))
  dedupeUnchangedEntries(before.records, next.records)
  dedupeUnchangedEntries(before.operations, next.operations)
  if (
    next.unreadableRecords !== before.unreadableRecords &&
    !dedupeUnchangedEntries(before.unreadableRecords, next.unreadableRecords)
  ) {
    next.unreadableRecords = before.unreadableRecords
  }
  return { before, next, writes: agentSessionStoreRowChanges(before, next) }
}

export function adoptAgentSessionStoreCachePatch(
  published: AgentSessionStoreState,
  next: AgentSessionStoreState,
  writes: AgentSessionStoreRowWrites
): void {
  writes.records.upsert.forEach(([id]) => published.records.set(id, next.records.get(id)!))
  writes.records.remove.forEach((id) => published.records.delete(id))
  applyUnreadableRows(published, writes.records)
  writes.operations.upsert.forEach(([key]) =>
    published.operations.set(key, next.operations.get(key)!)
  )
  writes.operations.remove.forEach((key) => published.operations.delete(key))
  if (writes.sessionTabs !== null) {
    published.sessionTabs = next.sessionTabs
    replaceSessionTabProtectionState(published, readSessionTabProtectionSnapshot(next))
  }
  if (writes.retiredClaimKeys !== null) {
    published.retiredClaimKeys = next.retiredClaimKeys
  }
}

export function notifyAgentSessionStoreCacheChanges(
  before: AgentSessionStoreState,
  after: AgentSessionStoreState,
  writes: AgentSessionStoreRowWrites
): void {
  if (!sessionCrewChanges.hasListeners()) {
    return
  }
  const unreadableIds = [
    ...(writes.records.unreadableUpsert?.map(([id]) => id) ?? []),
    ...(writes.records.unreadableRemove ?? [])
  ]
  const topologyChanged =
    writes.sessionTabs !== null ||
    writes.records.remove.length > 0 ||
    unreadableIds.length > 0 ||
    writes.records.upsert.some(([id]) => {
      const previous = before.records.get(id)
      const next = after.records.get(id)
      return (
        !previous ||
        !next ||
        previous.lease.claimStatus !== next.lease.claimStatus ||
        previous.provider !== next.provider ||
        !isDeepStrictEqual(previous.location, next.location) ||
        !isDeepStrictEqual(previous.conversationCommand, next.conversationCommand)
      )
    })
  const renamed = writes.records.upsert
    .filter(([id]) => {
      const previous = before.records.get(id)
      const next = after.records.get(id)
      return (
        previous?.conversationName !== next?.conversationName ||
        previous?.conversationNameSource !== next?.conversationNameSource
      )
    })
    .map(([id]) => id)
  if (topologyChanged) {
    const affected = new Set([
      ...writes.records.remove,
      ...unreadableIds,
      ...writes.records.upsert.map(([id]) => id)
    ])
    if (writes.sessionTabs) {
      for (const id of [
        ...(before.sessionTabs?.sessionIds() ?? []),
        ...(after.sessionTabs?.sessionIds() ?? [])
      ]) {
        if (before.sessionTabs?.tabIdFor(id) !== after.sessionTabs?.tabIdFor(id)) {
          affected.add(id)
        }
      }
    }
    sessionCrewChanges.notify(
      Object.assign(new Set(['records'] as const), {
        recordIds: [...affected],
        trafficAddresses: new Set([...affected].map((id) => `orca_session_id:${id}`))
      })
    )
  } else if (renamed.length) {
    sessionCrewChanges.notify(Object.assign(new Set(['names'] as const), { recordIds: renamed }))
  }
}

export function applyReadOnlyRestartStoreCommand(
  published: AgentSessionStoreState,
  command: Extract<AgentSessionStoreCommand, { kind: 'restart' }>
) {
  const next = copyAgentSessionStoreCache(published)
  const result = applyAgentSessionStoreCommand(next, command)
  attributeAgentSessionRuntime(published, next)
  if (result instanceof Map) {
    result.forEach((_v, id) => result.set(id, next.records.get(id)))
  }
  return { next, result, writes: agentSessionStoreRowChanges(published, next) }
}

export function agentSessionStoreCacheChanges(
  before: AgentSessionStoreState,
  after: AgentSessionStoreState,
  writes: AgentSessionStoreRowWrites
) {
  const unreadableChanged = before.unreadableRecords !== after.unreadableRecords
  return {
    senderIdentity: unreadableChanged || changesAgentSenderIdentity(before, after, writes),
    lineage:
      writes.records.remove.length > 0 ||
      unreadableChanged ||
      writes.records.upsert.some(
        ([id]) =>
          !isDeepStrictEqual(
            before.records.get(id)?.conversationCommand,
            after.records.get(id)?.conversationCommand
          )
      ),
    deaths: writes.records.upsert.flatMap(([id]) => {
      const death = after.records.get(id)?.lease.deathEvidence
      return death && !isDeepStrictEqual(before.records.get(id)?.lease.deathEvidence, death)
        ? [id]
        : []
    })
  }
}
