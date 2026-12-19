import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type Database from '../../../sqlite/sync-database'
import { clearSuccessor } from './agent-session-sender-identity-revision'
import type { AgentSessionStoreState } from './agent-session-store-state'
import type { RecordRowWrites } from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'

export const AGENT_SESSION_PREDECESSOR_IDS = `SELECT session_id FROM agent_session_records
    WHERE CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.conversationCommand.replacementSessionId') END = ?`
let predecessorWork = { seeks: 0, rows: 0 }

/** Every saved record whose clear command names this session, any phase, through the clear
 *  successor index: candidates for callers to validate, never proof of a committed clear. */
export function agentSessionRecordPredecessorIds(
  db: Database.Database,
  sessionId: string
): string[] {
  const rows = db.prepare(AGENT_SESSION_PREDECESSOR_IDS).all(sessionId)
  predecessorWork = { seeks: predecessorWork.seeks + 1, rows: predecessorWork.rows + rows.length }
  return rows.flatMap((row) => (typeof row.session_id === 'string' ? [row.session_id] : []))
}

type PredecessorNode = { prev: string | null; next: string | null }
const compareIds = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)
type PredecessorBucket = {
  head: string | null
  tail: string | null
  nodes: Map<string, PredecessorNode>
}

/** Reverse /clear edges, loaded once and kept by committed record changes with O(1) tail updates. */
export class AgentSessionClearIndex {
  private readonly buckets = new Map<string, PredecessorBucket>()
  private readonly successorsByOwner = new Map<string, Set<string>>()

  constructor(predecessors: ReadonlyMap<string, ReadonlySet<string>>) {
    for (const [successor, ids] of predecessors) {
      for (const id of ids.size > 1 ? [...ids].sort(compareIds) : ids) {
        this.append(successor, id)
        addClearPredecessor(this.successorsByOwner, successor, id)
      }
    }
  }

  list(sessionId: string): string[] {
    const bucket = this.buckets.get(sessionId)
    if (!bucket) {
      return []
    }
    const result: string[] = []
    let current = bucket.head
    while (current !== null) {
      result.push(current)
      current = bucket.nodes.get(current)?.next ?? null
    }
    return result
  }

  latest(sessionId: string): string | null {
    return this.buckets.get(sessionId)?.tail ?? null
  }

  applyCommitted(
    _before: AgentSessionStoreState,
    after: AgentSessionStoreState,
    records: RecordRowWrites
  ): void {
    const affected = new Set([
      ...records.upsert.map(([id]) => id),
      ...records.remove,
      ...(records.unreadableUpsert?.map(([id]) => id) ?? []),
      ...(records.unreadableRemove ?? [])
    ])
    for (const sessionId of affected) {
      const prior = this.successorsByOwner.get(sessionId)
      const unreadable: UnreadableWithLineage | undefined = after.unreadableRecords.get(sessionId)
      const next = new Set(unreadable?.conservativeSuccessors)
      for (const record of [after.records.get(sessionId), unreadable?.conversation]) {
        const successor = clearSuccessor(record)
        if (successor !== null) {
          next.add(successor)
        }
      }
      for (const successor of prior ?? []) {
        if (!next.has(successor)) {
          this.unlink(successor, sessionId)
        }
      }
      for (const successor of next) {
        if (!prior?.has(successor)) {
          this.append(successor, sessionId)
        }
      }
      if (next.size) {
        this.successorsByOwner.set(sessionId, next)
      } else {
        this.successorsByOwner.delete(sessionId)
      }
    }
  }

  private append(successor: string, sessionId: string): void {
    let bucket = this.buckets.get(successor)
    if (!bucket) {
      bucket = { head: null, tail: null, nodes: new Map() }
      this.buckets.set(successor, bucket)
    }
    if (bucket.nodes.has(sessionId)) {
      return
    }
    let prev = bucket.tail
    let next: string | null = null
    while (prev !== null && compareIds(prev, sessionId) > 0) {
      next = prev
      prev = bucket.nodes.get(prev)!.prev
    }
    bucket.nodes.set(sessionId, { prev, next })
    if (prev !== null) {
      bucket.nodes.get(prev)!.next = sessionId
    } else {
      bucket.head = sessionId
    }
    if (next !== null) {
      bucket.nodes.get(next)!.prev = sessionId
    } else {
      bucket.tail = sessionId
    }
  }

  private unlink(successor: string, sessionId: string): void {
    const bucket = this.buckets.get(successor)
    const node = bucket?.nodes.get(sessionId)
    if (!bucket || !node) {
      return
    }
    bucket.nodes.delete(sessionId)
    if (node.prev !== null) {
      bucket.nodes.get(node.prev)!.next = node.next
    } else {
      bucket.head = node.next
    }
    if (node.next !== null) {
      bucket.nodes.get(node.next)!.prev = node.prev
    } else {
      bucket.tail = node.prev
    }
    if (bucket.nodes.size === 0) {
      this.buckets.delete(successor)
    }
  }
}

function addClearPredecessor(
  predecessors: Map<string, Set<string>>,
  sessionId: string,
  successor: string | null
): void {
  if (successor !== null) {
    const ids = predecessors.get(successor) ?? new Set<string>()
    ids.add(sessionId)
    predecessors.set(successor, ids)
  }
}

type UnreadableEntry =
  AgentSessionStoreState['unreadableRecords'] extends Map<string, infer Entry> ? Entry : never
export type UnreadableWithLineage = UnreadableEntry & {
  conservativeSuccessors?: string[]
  unparseableClearPredecessors?: boolean
}

/** Extracts all conservative `/clear` successor targets from a raw record row (including duplicate-key JSON). */
export function inspectRawClearSuccessors(
  rawJson: string | null,
  ambiguous: boolean,
  readAllTargets: (json: string) => readonly { value?: unknown }[]
): { unparseable: boolean; successors: string[] } {
  let parsed: unknown
  try {
    parsed = rawJson === null ? null : JSON.parse(rawJson)
  } catch {
    return { unparseable: true, successors: [] }
  }
  if (rawJson === null || typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { unparseable: true, successors: [] }
  }
  const successors = new Set<string>()
  const cmd = 'conversationCommand' in parsed ? parsed.conversationCommand : undefined
  if (
    typeof cmd === 'object' &&
    cmd !== null &&
    'command' in cmd &&
    cmd.command === 'clear' &&
    'phase' in cmd &&
    cmd.phase === 'committed' &&
    'replacementSessionId' in cmd &&
    typeof cmd.replacementSessionId === 'string' &&
    cmd.replacementSessionId.length > 0
  ) {
    successors.add(cmd.replacementSessionId)
  }
  if (!ambiguous) {
    return { unparseable: false, successors: [...successors] }
  }
  if (rawJson.includes('\0')) {
    return { unparseable: true, successors: [...successors] }
  }
  try {
    for (const hit of readAllTargets(rawJson)) {
      if (typeof hit.value === 'string' && hit.value.length > 0) {
        successors.add(hit.value)
      }
    }
    return { unparseable: false, successors: [...successors] }
  } catch {
    return { unparseable: true, successors: [...successors] }
  }
}

export function collectUnreadableLineage() {
  const byOwner = new Map<string, Set<string>>()
  const unparseable = new Set<string>()
  return (
    state: AgentSessionStoreState,
    id: string,
    evidence: { unparseable: boolean; successors: string[] }
  ) => {
    for (const successor of evidence.successors) {
      addClearPredecessor(byOwner, successor, id)
    }
    if (evidence.unparseable) {
      unparseable.add(id)
    }
    const entry: UnreadableWithLineage | undefined = state.unreadableRecords.get(id)
    if (entry) {
      if (byOwner.has(id)) {
        entry.conservativeSuccessors = [...byOwner.get(id)!]
      }
      if (unparseable.has(id)) {
        entry.unparseableClearPredecessors = true
      }
    }
  }
}

/** Collect as journal rows are decoded, with conservative unreadable edges preserved regardless of row order. */
export function collectClearPredecessors() {
  const readable = new Map<string, Set<string>>()
  const unreadable = new Map<string, Set<string>>()
  const localFolderWorkspaceIds = new Set<string>()
  return {
    add(state: AgentSessionStoreState, id: string) {
      const record = state.records.get(id)
      addClearPredecessor(readable, id, clearSuccessor(record))
      if (
        record?.location.executionHostId === LOCAL_EXECUTION_HOST_ID &&
        record.location.workspaceId.startsWith('folder:')
      ) {
        localFolderWorkspaceIds.add(record.location.workspaceId)
      }
      const successor = clearSuccessor(state.unreadableRecords.get(id)?.conversation)
      if (successor !== null) {
        addClearPredecessor(unreadable, id, successor)
      }
    },
    addEdge(sessionId: string, successor: string) {
      addClearPredecessor(unreadable, sessionId, successor)
    },
    localFolderWorkspaceIds,
    finish() {
      for (const [successor, ids] of unreadable) {
        for (const id of ids) {
          addClearPredecessor(readable, id, successor)
        }
      }
      for (const [successor, ids] of readable) {
        if (ids.size > 1) {
          readable.set(successor, new Set([...ids].sort(compareIds)))
        }
      }
      return readable
    }
  }
}

const UNPARSEABLE_CLEAR_PREDECESSORS_PROP = 'hasUnparseableClearPredecessors'

export function markStoreStateUnparseableClearPredecessors(state: AgentSessionStoreState): void {
  const marked = [...state.unreadableRecords.values()].some(
    (entry: UnreadableWithLineage) => entry.unparseableClearPredecessors
  )
  Object.assign(state, { [UNPARSEABLE_CLEAR_PREDECESSORS_PROP]: marked })
}

export function hasUnparseableClearPredecessorsState(state: AgentSessionStoreState): boolean {
  return Object.getOwnPropertyDescriptor(state, UNPARSEABLE_CLEAR_PREDECESSORS_PROP)?.value === true
}
