import type { AgentSessionStoreRowWrites } from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import type { AgentSessionStoreState } from './agent-session-store-state'

type RecordsChangedListener = (sessionIds: readonly string[], tabsChanged: boolean) => void
type InlineChatRecordWriteListener = (stateDirectory: string) => void

const inlineChatRecordWriteListeners = new Set<InlineChatRecordWriteListener>()

/** Subscribe to committed inline-chat record writes across record stores without import cycles. */
export function onInlineChatRecordWrite(listener: InlineChatRecordWriteListener): () => void {
  inlineChatRecordWriteListeners.add(listener)
  return () => {
    inlineChatRecordWriteListeners.delete(listener)
  }
}

function inlineChatRecordsAffected(
  writes: AgentSessionStoreRowWrites,
  before: AgentSessionStoreState,
  after: AgentSessionStoreState
): boolean {
  return (
    writes.records.remove.some((id) => before.records.get(id)?.purpose === 'inline-chat') ||
    writes.records.upsert.some(
      ([id]) =>
        before.records.get(id)?.purpose === 'inline-chat' ||
        after.records.get(id)?.purpose === 'inline-chat'
    )
  )
}

/** Tells listeners which records a published commit wrote or removed, and whether it changed which
 *  chats have tabs. */
export class AgentSessionRecordsChanged {
  readonly listeners = new Set<RecordsChangedListener>()

  notify(
    writes: AgentSessionStoreRowWrites,
    before?: AgentSessionStoreState,
    after?: AgentSessionStoreState,
    stateDirectory?: string
  ): void {
    if (
      stateDirectory &&
      before &&
      after &&
      inlineChatRecordWriteListeners.size > 0 &&
      inlineChatRecordsAffected(writes, before, after)
    ) {
      for (const listener of inlineChatRecordWriteListeners) {
        try {
          listener(stateDirectory)
        } catch (error) {
          console.warn('[agent-session] inline-chat record write listener failed', error)
        }
      }
    }
    const changedIds = [...writes.records.upsert.map(([id]) => id), ...writes.records.remove]
    if (changedIds.length === 0 && writes.sessionTabs === null) {
      return
    }
    for (const listener of this.listeners) {
      try {
        listener(changedIds, writes.sessionTabs !== null)
      } catch (error) {
        // The commit is already published; a throw here would fail a write that succeeded.
        console.warn('[agent-session] records-changed listener failed', error)
      }
    }
  }
}
