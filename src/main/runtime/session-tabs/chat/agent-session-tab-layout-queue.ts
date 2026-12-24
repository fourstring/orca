import { noteRequestWrite } from '../../../persistence/request-write-scope'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { savedSessionId } from '../../agent-session/lifecycle/saved-structured-agent-session-restoration'
import type { WorkspaceSessionPartitionId } from '../../../../shared/workspace-session/teammate-homes-session-partition'
import type { LayoutApplyReply } from '../../../../shared/workspace-layout/workspace-layout-command-types'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import type { SavedPartitionCacheOwner } from '../../terminal/surface/saved-partition-layout-cache'
import {
  loadChatTabLayout,
  resolveChatTabLayoutDecision,
  type ChatTabChange,
  type ChatTabChangeOutcome,
  type ChatTabLayoutCommand
} from './agent-session-tab-layout'
import { notifyCommittedChatTabOpen } from './chat-tab-publication-confirmation'

const MAX_STALE_PLACEMENT_RETRIES = 3

export type QueuedChatTabChange = {
  worktreeId: string
  change: ChatTabChange
  eligible?: () => boolean
}

/** Serialize changes against the current layout so close follows open; log refusals and continue. */
export function createChatTabLayoutQueue(deps: {
  sessionOf: (worktreeId: string) => WorkspaceSessionState | null
  /** Called only with a saved session; unplaceable worktrees throw. */
  hostIdOf: (worktreeId: string) => WorkspaceSessionPartitionId
  /** Owning store for incremental saved-partition caching; released with the store. */
  cacheOwner?: () => SavedPartitionCacheOwner | null
  apply: (
    command: ChatTabLayoutCommand,
    run?: { admit: (partitions?: readonly WorkspaceSessionState[]) => boolean }
  ) => Promise<LayoutApplyReply>
  /** Optional batched commit for multi-change restoration; returning false falls back to `apply`. */
  applyBatch?: (changes: readonly QueuedChatTabChange[]) => Promise<boolean>
}) {
  let queue: Promise<void> = Promise.resolve()
  const pending = new Set<QueuedChatTabChange>()
  const reportOpenOutcome = (change: ChatTabChange, outcome: ChatTabChangeOutcome) => {
    if ('open' in change) {
      change.open.onOutcome?.(outcome)
    }
  }
  const reportRefusal = (
    kind: string,
    code: string,
    reason: string | undefined,
    notify: (outcome: ChatTabChangeOutcome) => void
  ) => {
    console.warn(`[agent-session-tabs] ${kind} refused:`, code, reason ?? '')
    notify({ ok: false, code, ...(reason ? { reason } : {}) })
  }
  const decisionNow = (
    { worktreeId, change }: QueuedChatTabChange,
    partitionOverride?: WorkspaceSessionState
  ) => {
    const session = partitionOverride ?? deps.sessionOf(worktreeId)
    if (!session) {
      if ('open' in change && change.open.sourceAnchor) {
        change.open.sourceAnchor.onRefused?.('layout_unavailable')
        return {
          kind: 'refused' as const,
          code: 'source_parent_unavailable',
          reason: 'layout_unavailable'
        }
      }
      return resolveChatTabLayoutDecision(
        LOCAL_EXECUTION_HOST_ID,
        undefined,
        undefined,
        worktreeId,
        change
      )
    }
    const hostId = deps.hostIdOf(worktreeId)
    const { loaded, activeGroupId } = loadChatTabLayout(
      hostId,
      session,
      worktreeId,
      partitionOverride ? null : deps.cacheOwner?.()
    )
    return resolveChatTabLayoutDecision(
      hostId,
      loaded.layout.workspaces[worktreeId],
      activeGroupId,
      worktreeId,
      change
    )
  }
  const enqueue = (
    input: readonly QueuedChatTabChange[] | (() => readonly QueuedChatTabChange[])
  ) => {
    if (typeof input !== 'function') {
      for (const change of input) {
        if ('open' in change.change) {
          pending.add(change)
        }
      }
    }
    queue = queue.then(async () => {
      let changes: readonly QueuedChatTabChange[]
      try {
        changes = typeof input === 'function' ? input() : input
      } catch (error) {
        console.warn('[agent-session-tabs] reading chat tab changes failed:', error)
        return
      }
      let runChanges = changes
      if (deps.applyBatch && changes.length > 1) {
        const actionable: QueuedChatTabChange[] = []
        const mutatedWorktrees = new Set<string>()
        for (const queued of changes) {
          try {
            if (queued.eligible && !queued.eligible()) {
              reportOpenOutcome(queued.change, { ok: false, code: 'superseded' })
              pending.delete(queued)
              continue
            }
            const decision = decisionNow(queued)
            if (decision.kind === 'command') {
              actionable.push(queued)
              mutatedWorktrees.add(queued.worktreeId)
            } else if (mutatedWorktrees.has(queued.worktreeId)) {
              actionable.push(queued)
            } else if (decision.kind === 'refused') {
              reportRefusal('openAgentSessionTab', decision.code, decision.reason, (o) =>
                reportOpenOutcome(queued.change, o)
              )
              pending.delete(queued)
            } else {
              reportOpenOutcome(queued.change, {
                ok: true,
                committed: false,
                ...(decision.groupId ? { groupId: decision.groupId } : {})
              })
              pending.delete(queued)
            }
          } catch (error) {
            pending.delete(queued)
            reportOpenOutcome(queued.change, {
              ok: false,
              code: 'apply_failed',
              reason: error instanceof Error ? error.message : String(error)
            })
            console.warn('[agent-session-tabs] a chat tab change failed:', error)
          }
        }
        if (actionable.length === 0) {
          return
        }
        if (actionable.length > 1) {
          let handled = false
          try {
            handled = await deps.applyBatch(actionable)
          } catch (error) {
            console.warn('[agent-session-tabs] a chat tab batch failed:', error)
          }
          if (handled) {
            for (const queued of actionable) {
              pending.delete(queued)
            }
            return
          }
        }
        runChanges = actionable
      }
      for (const queued of runChanges) {
        let outcomeReported = false
        const notifyOnce = (outcome: ChatTabChangeOutcome) => {
          if (!outcomeReported) {
            outcomeReported = true
            reportOpenOutcome(queued.change, outcome)
          }
        }
        try {
          let placementRetries = 0
          for (let step = 0; step < 2;) {
            if (queued.eligible && !queued.eligible()) {
              notifyOnce({ ok: false, code: 'superseded' })
              break
            }
            const decision = decisionNow(queued)
            if (decision.kind === 'refused') {
              reportRefusal('openAgentSessionTab', decision.code, decision.reason, notifyOnce)
              break
            }
            if (decision.kind === 'noop') {
              notifyOnce({
                ok: true,
                committed: false,
                ...(decision.groupId ? { groupId: decision.groupId } : {})
              })
              break
            }
            const { command } = decision
            let placementChanged = false
            const admission: {
              refusal?: { code: string; reason?: string }
              noop?: { groupId?: string }
            } = {}
            const reply = await deps.apply(command, {
              admit: (partitions) => {
                if (queued.eligible && !queued.eligible()) {
                  admission.refusal = { code: 'superseded' }
                  return false
                }
                const currentDecision = decisionNow(queued, partitions?.[0])
                if (currentDecision.kind === 'refused') {
                  admission.refusal = {
                    code: currentDecision.code,
                    ...(currentDecision.reason ? { reason: currentDecision.reason } : {})
                  }
                  return false
                }
                if (currentDecision.kind === 'noop') {
                  admission.noop = currentDecision.groupId
                    ? { groupId: currentDecision.groupId }
                    : {}
                  return false
                }
                const current = currentDecision.command
                if (JSON.stringify(current) !== JSON.stringify(command)) {
                  placementChanged =
                    command.type === 'openAgentSessionTab' &&
                    current.type === command.type &&
                    current.workspace === command.workspace &&
                    current.tabId === command.tabId &&
                    current.sessionId === command.sessionId &&
                    current.agent === command.agent
                  return false
                }
                return (
                  command.type !== 'closeTabs' ||
                  !partitions ||
                  partitions.every((partition) => {
                    const tab = partition.unifiedTabs?.[queued.worktreeId]?.find(
                      (candidate) => candidate.id === command.tabIds[0]
                    )
                    const sessionId =
                      'open' in queued.change ? queued.change.open.sessionId : queued.change.close
                    return !!tab && savedSessionId(tab) === sessionId
                  })
                )
              }
            })
            if (admission.refusal) {
              reportRefusal(
                command.type,
                admission.refusal.code,
                admission.refusal.reason,
                notifyOnce
              )
              break
            }
            if (admission.noop) {
              notifyOnce({ ok: true, committed: false, ...admission.noop })
              break
            }
            if (
              placementChanged &&
              !reply.ok &&
              reply.code === 'tab_not_found' &&
              placementRetries < MAX_STALE_PLACEMENT_RETRIES
            ) {
              placementRetries++
              continue
            }
            if (!reply.ok) {
              console.warn(`[agent-session-tabs] ${command.type} refused:`, reply.code)
              notifyOnce({ ok: false, code: reply.code })
              break
            }
            if (!('open' in queued.change) || command.type !== 'closeTabs') {
              notifyCommittedChatTabOpen(queued.change, command, notifyOnce)
              break
            }
            step++
          }
        } catch (error) {
          notifyOnce({
            ok: false,
            code: 'apply_failed',
            reason: error instanceof Error ? error.message : String(error)
          })
          console.warn('[agent-session-tabs] a chat tab change failed:', error)
        } finally {
          pending.delete(queued)
        }
      }
    })
    // A request that queued these changes answers after they reach main's layout.
    noteRequestWrite(queue)
    return queue
  }
  return Object.assign(enqueue, { pendingOpens: () => [...pending] })
}
