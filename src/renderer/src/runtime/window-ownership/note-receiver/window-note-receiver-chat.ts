import { agentChatPermissionModes } from '../../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import { AGENT_SESSION_PERMISSION_MODES_RUNTIME_CAPABILITY } from '../../../../../shared/agent-session/options/permissions/agent-session-permission-modes-capability'
import { chatPaneKey } from '../../../../../shared/agent-session/view/structured-agent-session-projection'
import { isStructuredTab } from '../../../../../shared/agent-session/view/structured-agent-session-tab'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type {
  WindowDelivery,
  WindowReply,
  WindowReplyRefusal,
  WindowRequest
} from '../../../../../shared/window-ownership/window-request'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { sendGuardedStructuredAgentSessionMessage } from '@/components/native-chat/session/structured/delivery/structured-agent-session-message-sender'
import { readStructuredChatHostPermissionVerdict } from '@/runtime/native-chat/host-capabilities/structured-chat-host-permission'
import {
  executionHostIdForStructuredTarget,
  structuredAgentSessionTargetForTab
} from '@/runtime/native-chat/session-ownership/structured-agent-session-owner'
import type { RuntimeEnvironmentRegistration } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { captureRuntimeTargetPairing } from '@/runtime/rpc/environment-revisions/runtime-target-pairing'
import { useAppStore } from '@/store/index'
import { verifyUnsentDiffComments } from '@/store/slices/diff-comments/diff-comment-delivery-cleanup'
import { readAppRuntimeStatuses } from '@/store/slices/runtime-status/views/app-runtime-status-binding'
import { evaluateChatTargetEligibility } from './window-note-receiver-chat-eligibility'
import { mapGuardedChatSettlement } from './window-note-receiver-chat-settlement'
import {
  refused,
  resolveOwnedWindowShare,
  resolveWorkspaceWriteDisabledReason,
  type OwnedWindowShare
} from './window-note-receiver-context'
import { selectOwnedWindowTabs } from './window-note-receiver-tabs'

type DeliverNotesDelivery = WindowDelivery & {
  request: Extract<WindowRequest, { op: 'deliverNotes' }>
}

type VerifiedChatTarget =
  | {
      readonly ok: true
      readonly share: OwnedWindowShare
      readonly tab: Tab
      readonly runtimeTarget: RuntimeClientTarget
    }
  | { readonly ok: false; readonly refusal: WindowReplyRefusal['reason'] }

function shouldVerifyLegacyChatHostPermission(environmentId: string): boolean {
  const status = readAppRuntimeStatuses().get(environmentId)?.status
  return Boolean(
    status && !status.capabilities?.includes(AGENT_SESSION_PERMISSION_MODES_RUNTIME_CAPABILITY)
  )
}

export async function deliverNotesToChatTarget(
  delivery: DeliverNotesDelivery,
  prompt: string,
  isInstalled: () => boolean
): Promise<WindowReply['result']> {
  const { request, expiresAt } = delivery
  if (request.target.kind !== 'agent-session' || !delivery.tabId || !delivery.groupId) {
    return refused('binding_changed')
  }
  const sessionId = request.target.entityId
  const expectedTabId = delivery.tabId
  const expectedGroupId = delivery.groupId
  const verifyChatCurrent = (
    expectedRegistration: RuntimeEnvironmentRegistration | undefined
  ): VerifiedChatTarget => {
    const state = useAppStore.getState()
    const shareResult = resolveOwnedWindowShare(state, request.display, isInstalled, expiresAt, {
      ownerKey: request.ownerKey,
      expectedRegistration
    })
    if (!shareResult.ok) {
      return shareResult
    }
    const ownedTabs = selectOwnedWindowTabs(state, request.display)
    if (ownedTabs.hasAmbiguousGroups) {
      return { ok: false, refusal: 'ambiguous_group' }
    }
    const matches = ownedTabs.ownedUnifiedTabs.filter(
      (tab) => isStructuredTab(tab) && tab.entityId === sessionId
    )
    if (matches.length === 0) {
      return {
        ok: false,
        refusal: ownedTabs.ambiguousTabIds.has(expectedTabId) ? 'ambiguous_tab' : 'missing_tab'
      }
    }
    if (matches.length !== 1) {
      return { ok: false, refusal: 'ambiguous_tab' }
    }
    const tab = matches[0]
    if (tab.id !== expectedTabId) {
      return { ok: false, refusal: 'binding_changed' }
    }
    if (tab.groupId !== expectedGroupId) {
      return { ok: false, refusal: 'moved' }
    }
    const runtimeTarget = structuredAgentSessionTargetForTab(state, tab)
    if (
      !runtimeTarget ||
      executionHostIdForStructuredTarget(runtimeTarget) !== request.display.hostId
    ) {
      return { ok: false, refusal: 'display_mismatch' }
    }
    const workspaceDisabledReason = resolveWorkspaceWriteDisabledReason(state, request.display)
    const entry = state.agentStatusByPaneKey.get(chatPaneKey(sessionId))
    const eligibility = evaluateChatTargetEligibility(
      request.display,
      tab,
      runtimeTarget,
      entry,
      workspaceDisabledReason
    )
    if (!eligibility.eligible) {
      return { ok: false, refusal: eligibility.refusal }
    }
    return { ok: true, share: shareResult.share, tab, runtimeTarget }
  }
  const initial = verifyChatCurrent(undefined)
  if (!initial.ok) {
    return refused(initial.refusal)
  }
  const capturedRegistration = initial.share.registration
  const guardedTarget = captureRuntimeTargetPairing(
    initial.runtimeTarget,
    request.display.server?.pairingRevision
  ).target
  const sent = sendGuardedStructuredAgentSessionMessage({
    sessionId,
    target: guardedTarget,
    text: prompt,
    expectedEnvironmentRuntimeId: request.display.server?.runtimeId,
    expectedEnvironmentPairingRevision: request.display.server?.pairingRevision,
    expiresAt,
    verifyBeforeSend: () => {
      const current = verifyChatCurrent(capturedRegistration)
      return current.ok ? { ok: true } : { ok: false, reason: current.refusal }
    },
    precheck: async () => {
      const before = verifyChatCurrent(capturedRegistration)
      if (!before.ok) {
        return { ok: false, reason: before.refusal }
      }
      const verified = await verifyUnsentDiffComments(before.share.owner, request.notes, {
        server: request.display.server,
        isCurrent: () => verifyChatCurrent(capturedRegistration).ok
      })
      if (!verified) {
        const current = verifyChatCurrent(capturedRegistration)
        return { ok: false, reason: current.ok ? 'binding_changed' : current.refusal }
      }
      const after = verifyChatCurrent(capturedRegistration)
      if (!after.ok) {
        return { ok: false, reason: after.refusal }
      }
      if (
        after.runtimeTarget.kind === 'environment' &&
        after.tab.agentSessionAgent &&
        agentChatPermissionModes(after.tab.agentSessionAgent) !== null &&
        shouldVerifyLegacyChatHostPermission(after.runtimeTarget.environmentId)
      ) {
        const permission = await readStructuredChatHostPermissionVerdict(
          guardedTarget,
          after.tab.agentSessionAgent
        )
        if (permission.kind !== 'allowed') {
          return {
            ok: false,
            reason: permission.kind === 'unreachable' ? 'window_unavailable' : 'forbidden'
          }
        }
        const postPermission = verifyChatCurrent(capturedRegistration)
        if (!postPermission.ok) {
          return { ok: false, reason: postPermission.refusal }
        }
      }
      return { ok: true }
    }
  })
  const settled = await sent.settlement
  return mapGuardedChatSettlement(settled, sessionId, expectedTabId)
}
