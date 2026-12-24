import { formatAgentTypeLabel } from '../../../../../shared/agent-status/presentation/agent-type-label'
import { toRemoteRuntimePtyId } from '../../../../../shared/remote-runtime/remote-runtime-pty-id'
import { hasRuntimeRpcErrorCode } from '../../../../../shared/remote-runtime/rpc/runtime-rpc-error-code'
import type {
  RuntimeTerminalListResultWithoutPreview,
  RuntimeTerminalSummaryWithoutPreview
} from '../../../../../shared/terminal/runtime/runtime-terminal-contracts'
import type {
  NoteCandidate,
  WindowDelivery,
  WindowReplyRefusal,
  WindowRequest
} from '../../../../../shared/window-ownership/window-request'
import { makePaneKey } from '../../../../../shared/workspace-layout/stable-pane-id'
import { toHostSessionTabId } from '../../../../../shared/workspace-layout/terminal-surface-id'
import type { NotesSendAgentTarget } from '@/lib/agent-session/messaging/notes-send-agent-targets'
import { terminalPaneSendRefusal } from '@/lib/agent-session/messaging/running-agent-targets'
import { createGuardedHostChangedError } from '@/lib/agent-session/messaging/terminal/active-agent-terminal-host-binding'
import { isRuntimeTimeout } from '@/lib/agent-session/messaging/terminal/active-agent-terminal-send-readiness'
import { callRuntimeRpcResponse } from '@/runtime/rpc/calls/runtime-rpc-call'
import { captureRuntimeTargetPairing } from '@/runtime/rpc/environment-revisions/runtime-target-pairing'
import { toRuntimeWorktreeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import { useAppStore } from '@/store/index'
import {
  deriveCandidateDotState,
  disambiguateSameTabTerminalCandidates,
  resolveSafeTerminalLeafName,
  sanitizeSafeDisplayLabel,
  type TerminalCandidateDraft
} from './window-note-receiver-candidates'
import {
  hasVerifiedIncarnationGuardCapability,
  remainingDeliveryBudgetMs,
  resolveOwnedWindowShare,
  resolveWorkspaceWriteDisabledReason,
  type OwnedWindowShare
} from './window-note-receiver-context'
import {
  countWorkspacePtyBindings,
  findWorkspaceTerminalLeafBinding,
  selectOwnedWindowTabs
} from './window-note-receiver-tabs'

const TERMINAL_LIST_LIMIT = 200
const TERMINAL_LIST_CAP_MS = 3000
const MISSING_INCARNATION_GUARD_REASON = 'Update Orca on this host to send to this agent'

type ListTargetsDelivery = WindowDelivery & {
  request: Extract<WindowRequest, { op: 'listNoteTargets' }>
}

function indexLiveTerminalsByHostPane(
  terminals: readonly RuntimeTerminalSummaryWithoutPreview[]
): Map<string, RuntimeTerminalSummaryWithoutPreview | null> {
  const byPane = new Map<string, RuntimeTerminalSummaryWithoutPreview | null>()
  for (const terminal of terminals) {
    if (
      terminal.orphaned ||
      !terminal.connected ||
      !terminal.writable ||
      !terminal.ptyId ||
      !terminal.incarnationId?.trim()
    ) {
      continue
    }
    const key = `${terminal.tabId}\0${terminal.leafId}`
    byPane.set(key, byPane.has(key) ? null : terminal)
  }
  return byPane
}

export async function listLiveTerminalNoteCandidates(
  delivery: ListTargetsDelivery,
  initialShare: OwnedWindowShare,
  derivedTerminalTargets: readonly NotesSendAgentTarget[],
  isInstalled: () => boolean
): Promise<
  | { readonly ok: true; readonly candidates: readonly NoteCandidate[] }
  | { readonly ok: false; readonly refusal: WindowReplyRefusal['reason'] }
> {
  if (derivedTerminalTargets.length === 0) {
    return { ok: true, candidates: [] }
  }
  const { request, expiresAt } = delivery
  const { display } = request
  const expectedRegistration = initialShare.registration
  let guardRefusal: WindowReplyRefusal['reason'] | null = null
  const assertListCurrent = (): void => {
    const current = resolveOwnedWindowShare(
      useAppStore.getState(),
      display,
      isInstalled,
      expiresAt,
      { expectedRegistration }
    )
    if (!current.ok) {
      guardRefusal = current.refusal
      throw createGuardedHostChangedError()
    }
  }
  const timeoutMs = remainingDeliveryBudgetMs(expiresAt, TERMINAL_LIST_CAP_MS)
  if (timeoutMs <= 0) {
    return { ok: false, refusal: 'timeout' }
  }
  const guardedTarget = captureRuntimeTargetPairing(
    initialShare.runtimeTarget,
    display.server?.pairingRevision,
    assertListCurrent
  ).target
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), Math.max(1, expiresAt - Date.now()))
  let terminals: readonly RuntimeTerminalSummaryWithoutPreview[]
  try {
    const response = await callRuntimeRpcResponse<RuntimeTerminalListResultWithoutPreview>(
      guardedTarget,
      'terminal.list',
      {
        worktree: toRuntimeWorktreeSelector(display.workspaceKey),
        limit: TERMINAL_LIST_LIMIT,
        includeVisualLayouts: false,
        includePreview: false
      },
      {
        timeoutMs,
        signal: abort.signal,
        expectedEnvironmentPairingRevision: display.server?.pairingRevision,
        expectedEnvironmentRuntimeId: display.server?.runtimeId,
        beforeSend: assertListCurrent
      }
    )
    if (
      initialShare.runtimeTarget.kind === 'environment' &&
      response._meta.runtimeId !== display.server?.runtimeId
    ) {
      return { ok: false, refusal: 'binding_changed' }
    }
    terminals = response.result.terminals
  } catch (error) {
    if (guardRefusal) {
      return { ok: false, refusal: guardRefusal }
    }
    if (!isInstalled()) {
      return { ok: false, refusal: 'cancelled' }
    }
    if (hasRuntimeRpcErrorCode(error, 'runtime_environment_changed')) {
      return { ok: false, refusal: 'binding_changed' }
    }
    if (Date.now() >= expiresAt || isRuntimeTimeout(error)) {
      return { ok: false, refusal: 'timeout' }
    }
    return { ok: false, refusal: 'window_unavailable' }
  } finally {
    clearTimeout(timer)
  }
  const latestState = useAppStore.getState()
  const latestShare = resolveOwnedWindowShare(latestState, display, isInstalled, expiresAt, {
    expectedRegistration
  })
  if (!latestShare.ok) {
    return latestShare
  }
  const ownedTabs = selectOwnedWindowTabs(latestState, display)
  const ptyCounts = countWorkspacePtyBindings(latestState, display.workspaceKey)
  const liveByHostPane = indexLiveTerminalsByHostPane(terminals)
  const workspaceDisabledReason = resolveWorkspaceWriteDisabledReason(latestState, display)
  const supportsIncarnationGuard = hasVerifiedIncarnationGuardCapability(
    latestShare.share.runtimeTarget,
    display.server
  )
  const allowLegacySameWindow = delivery.sameWindow === true
  const now = Date.now()
  const drafts: TerminalCandidateDraft[] = []
  for (const derived of derivedTerminalTargets) {
    if (derived.messageTarget.kind !== 'terminal') {
      continue
    }
    const { tabId, leafId } = derived.messageTarget
    const bindingResult = findWorkspaceTerminalLeafBinding(
      latestState,
      ownedTabs,
      ptyCounts,
      tabId,
      leafId
    )
    if (!bindingResult.ok) {
      continue
    }
    const live = liveByHostPane.get(`${toHostSessionTabId(tabId)}\0${leafId}`)
    if (!live || !live.incarnationId) {
      continue
    }
    const expectedDesktopPtyId =
      latestShare.share.runtimeTarget.kind === 'environment'
        ? toRemoteRuntimePtyId(live.handle, latestShare.share.runtimeTarget.environmentId)
        : live.ptyId
    if (!expectedDesktopPtyId || expectedDesktopPtyId !== bindingResult.binding.desktopPtyId) {
      continue
    }
    const paneRefusal = terminalPaneSendRefusal(latestState, display.workspaceKey, tabId, leafId)
    const missingGuard = !supportsIncarnationGuard && !allowLegacySameWindow
    const disabledReason =
      workspaceDisabledReason ??
      derived.disabledReason ??
      paneRefusal ??
      (missingGuard ? MISSING_INCARNATION_GUARD_REASON : undefined)
    const verifiedLeafId = bindingResult.binding.leafId
    const entry = latestState.agentStatusByPaneKey.get(makePaneKey(tabId, verifiedLeafId))
    const { terminalTab } = bindingResult.binding
    const name =
      sanitizeSafeDisplayLabel(terminalTab.customTitle) ??
      sanitizeSafeDisplayLabel(terminalTab.quickCommandLabel) ??
      formatAgentTypeLabel(derived.agentType)
    const dotState = deriveCandidateDotState(entry, true, now)
    const lastActivityAt =
      entry?.updatedAt ??
      entry?.stateStartedAt ??
      live.lastOutputAt ??
      bindingResult.binding.unifiedTab.lastFocusedAt
    const leafVisibleName = resolveSafeTerminalLeafName(
      live,
      latestState.terminalLayoutsByTabId?.[tabId],
      verifiedLeafId,
      terminalTab
    )
    drafts.push({
      paneIndex: bindingResult.binding.paneIndex,
      leafVisibleName,
      candidate: {
        tabId: bindingResult.binding.unifiedTab.id,
        target: {
          kind: 'terminal',
          leafId: verifiedLeafId,
          ptyId: bindingResult.binding.desktopPtyId,
          handle: live.handle,
          incarnationId: live.incarnationId
        },
        name,
        ...(disabledReason ? { disabledReason } : {}),
        ...(derived.agentType ? { agentType: derived.agentType } : {}),
        ...(dotState ? { state: dotState } : {}),
        ...(lastActivityAt !== undefined ? { lastActivityAt } : {})
      }
    })
  }
  return { ok: true, candidates: disambiguateSameTabTerminalCandidates(drafts) }
}
