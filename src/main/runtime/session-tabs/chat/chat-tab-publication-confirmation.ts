// Shared verification of committed saved chat-tab writes before projecting background worker tabs.

import { isReopenedChatTabId } from '../../../../shared/agent-session/view/structured-agent-session-host-tab-id'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import type { VerifiedSourceGroupAnchor } from '../../../persistence/terminal-topology/pane-admission/source-group-anchor'
import type { MainSessionTabRows } from '../layout/main-session-tab-rows'
import type {
  ChatTabChange,
  ChatTabChangeOutcome,
  ChatTabLayoutCommand
} from './agent-session-tab-layout'
import { windowlessStructuredSessionTabSaveEligible } from './structured-session-tab-presentation'
import type { StructuredSessionTabPublicationInput } from './structured-session-tab-publication'

export type WindowlessChatTabSaveInput = Pick<
  StructuredSessionTabPublicationInput,
  'sessionId' | 'agent' | 'placement' | 'tabId'
> & {
  eligible?: () => boolean
  sourceAnchor?: VerifiedSourceGroupAnchor
  onOutcome?: (outcome: ChatTabChangeOutcome) => void
}

const DEFINITE_CHAT_TAB_PUBLICATION_REFUSALS: ReadonlySet<string> = new Set([
  'source_parent_unavailable',
  'tab_placement_conflict',
  'host_not_owned',
  'wsl_move_in_progress',
  'tab_closed',
  'group_not_found',
  'workspace_not_found',
  'tab_not_found',
  'superseded'
])

export function isDefiniteChatTabPublicationRefusal(code: string | undefined): boolean {
  return code !== undefined && DEFINITE_CHAT_TAB_PUBLICATION_REFUSALS.has(code)
}

export class ChatTabPublicationRefusedError extends Error {
  readonly code: string
  readonly reason?: string
  readonly definiteRefusal: boolean

  constructor(
    message: string,
    options: { code: string; reason?: string; definiteRefusal: boolean }
  ) {
    super(message)
    this.name = 'ChatTabPublicationRefusedError'
    this.code = options.code
    this.reason = options.reason
    this.definiteRefusal = options.definiteRefusal
  }
}

export function throwIfChatTabOutcomeRefused(
  outcome: ChatTabChangeOutcome | undefined,
  label: string
): void {
  if (outcome && !outcome.ok) {
    throw new ChatTabPublicationRefusedError(
      `${label} refused (${outcome.code}${outcome.reason ? `: ${outcome.reason}` : ''}).`,
      {
        code: outcome.code,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        definiteRefusal: isDefiniteChatTabPublicationRefusal(outcome.code)
      }
    )
  }
}

export function confirmSavedHostChatTab(args: {
  sessionId: string
  tabId: string
  sourceAnchor: VerifiedSourceGroupAnchor | undefined
  attempted: boolean
  saveOutcome: ChatTabChangeOutcome | undefined
  savedOrder: MainSessionTabRows | undefined
}): void {
  throwIfChatTabOutcomeRefused(args.saveOutcome, 'Chat tab publication')
  if (
    args.sourceAnchor &&
    (!args.saveOutcome?.ok || !args.saveOutcome.committed || !args.saveOutcome.groupId)
  ) {
    if (args.saveOutcome?.ok && !args.saveOutcome.committed) {
      throw new ChatTabPublicationRefusedError(
        'Anchored chat tab publication refused: existing tab did not commit through the parent anchor.',
        {
          code: 'tab_placement_conflict',
          reason: 'existing_tab_not_anchored',
          definiteRefusal: true
        }
      )
    }
    throw new ChatTabPublicationRefusedError(
      'Anchored chat tab publication was not confirmed by a committed layout write.',
      { code: 'tab_unconfirmed', reason: 'missing_anchored_commit', definiteRefusal: false }
    )
  }
  const matchedTab = args.savedOrder?.tabs.find(
    (tab) =>
      tab.type === 'agent-session' &&
      tab.sessionId === args.sessionId &&
      (tab.id === args.tabId || (!isReopenedChatTabId(tab.id) && !isReopenedChatTabId(args.tabId)))
  )
  const groupConfirmed =
    !args.sourceAnchor ||
    Boolean(
      matchedTab &&
      args.savedOrder?.tabGroups?.some((group) => group.tabOrder.includes(matchedTab.id))
    )
  if (!matchedTab || !groupConfirmed || (!args.attempted && !args.saveOutcome?.ok)) {
    throw new ChatTabPublicationRefusedError(
      'Chat tab publication was not confirmed in saved layout.',
      { code: 'tab_unconfirmed', reason: 'missing_from_saved_layout', definiteRefusal: false }
    )
  }
}

export function assertOrdinaryPlacementChatTabSaved(
  savedOrder: MainSessionTabRows | undefined,
  sessionId: string,
  tabId: string
): void {
  if (
    !savedOrder?.tabs.some(
      (tab) =>
        tab.type === 'agent-session' &&
        tab.sessionId === sessionId &&
        (tab.id === tabId || (!isReopenedChatTabId(tab.id) && !isReopenedChatTabId(tabId)))
    )
  ) {
    throw new Error('Chat tab publication was superseded')
  }
}

export function confirmSavedPersonChatTab(args: {
  list: string
  sessionId: string
  sourceAnchor: VerifiedSourceGroupAnchor | undefined
  outcome: ChatTabChangeOutcome | undefined
  saved: WorkspaceSessionState | undefined
}): { groupId?: string; afterTabId?: string } {
  if (!args.outcome || !args.outcome.ok) {
    const code = args.outcome ? args.outcome.code : 'tab_unconfirmed'
    const reason = args.outcome?.reason
    throw new ChatTabPublicationRefusedError(
      `Teammate chat tab publication failed (${code}${reason ? `: ${reason}` : ''}).`,
      {
        code,
        ...(reason ? { reason } : {}),
        definiteRefusal: isDefiniteChatTabPublicationRefusal(code)
      }
    )
  }
  if (args.sourceAnchor && (!args.outcome.committed || !args.outcome.groupId)) {
    throw new ChatTabPublicationRefusedError(
      'Anchored teammate chat tab publication refused: existing tab did not commit through the parent anchor.',
      {
        code: 'tab_placement_conflict',
        reason: 'existing_tab_not_anchored',
        definiteRefusal: true
      }
    )
  }
  const savedTab = args.saved?.unifiedTabs?.[args.list]?.find(
    (tab) => tab.contentType === 'agent-session' && tab.entityId === args.sessionId
  )
  const savedGroups = args.saved?.tabGroups?.[args.list]
  const groupConfirmed =
    !args.sourceAnchor ||
    Boolean(savedTab && savedGroups?.some((group) => group.tabOrder.includes(savedTab.id)))
  if (!savedTab || !groupConfirmed) {
    throw new ChatTabPublicationRefusedError(
      'Teammate chat tab publication was not confirmed in saved layout.',
      { code: 'tab_unconfirmed', reason: 'missing_from_saved_layout', definiteRefusal: false }
    )
  }
  return {
    ...(args.outcome.groupId ? { groupId: args.outcome.groupId } : {}),
    ...(args.outcome.afterTabId ? { afterTabId: args.outcome.afterTabId } : {})
  }
}

export function checkWindowlessChatSaveEligible(args: {
  session: WorkspaceSessionState | null
  worktreeId: string
  sessionId: string
  tabId: string
  eligible?: () => boolean
  sourceAnchor?: VerifiedSourceGroupAnchor
  onOutcome?: (outcome: ChatTabChangeOutcome) => void
}): boolean {
  if (!args.session && args.sourceAnchor) {
    args.sourceAnchor.onRefused?.('layout_unavailable')
    args.onOutcome?.({
      ok: false,
      code: 'source_parent_unavailable',
      reason: 'layout_unavailable'
    })
    return false
  }
  return (
    !!args.session &&
    args.eligible?.() !== false &&
    windowlessStructuredSessionTabSaveEligible(
      args.sessionId,
      args.tabId,
      args.session,
      args.worktreeId
    )
  )
}

export function notifyCommittedChatTabOpen(
  change: ChatTabChange,
  command: ChatTabLayoutCommand,
  notify: (outcome: ChatTabChangeOutcome) => void
): void {
  if (!('open' in change) || command.type !== 'openAgentSessionTab') {
    return
  }
  if (change.open.sourceAnchor && command.groupId) {
    change.open.sourceAnchor.onCommitted?.({
      tabId: command.tabId,
      groupId: command.groupId,
      ...(command.afterTabId ? { afterTabId: command.afterTabId } : {})
    })
  }
  notify({
    ok: true,
    committed: true,
    tabId: command.tabId,
    ...(command.groupId ? { groupId: command.groupId } : {}),
    ...(command.afterTabId ? { afterTabId: command.afterTabId } : {})
  })
}

export async function saveAndConfirmHostChatTab(args: {
  input: StructuredSessionTabPublicationInput
  tabId: string
  eligible: () => boolean
  save: (saveInput: WindowlessChatTabSaveInput) => Promise<boolean>
  readSavedOrder: () => MainSessionTabRows | undefined
}): Promise<MainSessionTabRows | undefined> {
  const { input, tabId, eligible } = args
  const mustConfirm = Boolean(input.sourceAnchor || input.requirePublishedTab)
  let saveOutcome: ChatTabChangeOutcome | undefined
  const saving = args.save({
    ...input,
    eligible,
    ...(tabId ? { tabId } : {}),
    ...(mustConfirm
      ? {
          onOutcome: (reported) => {
            saveOutcome = reported
          }
        }
      : {})
  })
  input.workspaceAuthority?.saving(saving.then(() => undefined))
  const attempted = input.placement || mustConfirm ? await saving : false
  if (mustConfirm) {
    const savedOrder = args.readSavedOrder()
    confirmSavedHostChatTab({
      sessionId: input.sessionId,
      tabId,
      sourceAnchor: input.sourceAnchor,
      attempted,
      saveOutcome,
      savedOrder
    })
    return savedOrder
  }
  if (attempted) {
    const savedOrder = args.readSavedOrder()
    assertOrdinaryPlacementChatTabSaved(savedOrder, input.sessionId, tabId)
    return savedOrder
  }
  return undefined
}
