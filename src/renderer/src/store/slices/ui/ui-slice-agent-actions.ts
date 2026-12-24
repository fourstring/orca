import type { UISlice, UISliceGet, UISliceSet } from './ui-slice-contract'
import { formatAgentTypeLabel } from '../../../../../shared/agent-status/presentation/agent-type-label'
import { agentKindForAgentType } from '../../../lib/agent-status/aggregation/worktree-agent-status'
import {
  deriveRunningAgentSendTargets,
  resolveRunningAgentSendTarget,
  runningAgentMessageTarget,
  runningAgentSendTargetAgentType
} from '../../../lib/agent-session/messaging/running-agent-targets'
import { translate } from '@/i18n/i18n'
import { activeAgentNotesSendFailureMessage } from '@/lib/agent-session/messaging/terminal/active-agent-note-send-result'
import {
  acquireNoteTargetDiscoverySession,
  disposeNoteTargetDiscoverySession
} from '@/runtime/window-ownership/note-source'
import { sendDesktopNoteBatchToSidebarTarget } from './sidebar-desktop-note-send'
import { createUiActivityActions } from './ui-slice-activity-actions'
import { editorViewTab } from '../editor/tabs/editor-view-placement'
import { openDiffNotesSendMenuInActiveWorktree } from './diff-notes-send-menu-target'
import { isTabWindow } from '@/lib/workspace/ownership/window-ownership-identity'

let agentSendTargetModeInstanceCounter = 0

function createAgentSendTargetModeInstanceId(): string {
  agentSendTargetModeInstanceCounter += 1
  return `${Date.now()}:${agentSendTargetModeInstanceCounter}`
}

export function createUiAgentActions(
  set: UISliceSet,
  get: UISliceGet
): Pick<
  UISlice,
  | 'sidebarOpen'
  | 'sidebarWidth'
  | 'toggleSidebar'
  | 'setSidebarOpen'
  | 'setSidebarWidth'
  | 'agentSendPopoverTargetMode'
  | 'openAgentSendPopoverTargetMode'
  | 'closeAgentSendPopoverTargetMode'
  | 'sendPromptToSidebarAgentTarget'
  | 'diffNotesSendMenuOpenRequest'
  | 'openDiffNotesSendMenuForActiveWorktree'
  | 'consumeDiffNotesSendMenuOpenRequest'
  | 'acknowledgedAgentsByPaneKey'
  | 'acknowledgeAgents'
  | 'unacknowledgeAgents'
  | 'activityClearedAtByPaneKey'
  | 'applyActivityClearedAt'
  | 'manuallyUnreadTurnsByPaneKey'
  | 'clearManuallyUnreadTurns'
> {
  return {
    ...createUiActivityActions(set, get),
    sidebarOpen: !isTabWindow(),
    sidebarWidth: 280,
    toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
    setSidebarOpen: (open) => set({ sidebarOpen: open }),
    setSidebarWidth: (width) => set({ sidebarWidth: width }),
    agentSendPopoverTargetMode: null,
    openAgentSendPopoverTargetMode: (args) => {
      const previousMode = get().agentSendPopoverTargetMode
      if (previousMode?.id === args.id && previousMode.status === 'sending') {
        return
      }
      if (
        args.source === 'diff-notes' &&
        args.noteDelivery &&
        args.noteDelivery.batch.notes.length === 0
      ) {
        return
      }
      const desktopNoteDelivery =
        args.source === 'diff-notes' &&
        args.noteDelivery &&
        args.noteDelivery.batch.notes.length > 0
          ? args.noteDelivery
          : undefined
      if (
        previousMode?.noteDelivery &&
        previousMode.noteDelivery.sessionId !== desktopNoteDelivery?.sessionId
      ) {
        disposeNoteTargetDiscoverySession(previousMode.noteDelivery.sessionId)
      }
      if (desktopNoteDelivery) {
        const instanceId = createAgentSendTargetModeInstanceId()
        const shouldReveal =
          previousMode?.id !== args.id || previousMode.worktreeId !== args.worktreeId
        acquireNoteTargetDiscoverySession(desktopNoteDelivery.sessionId, {
          owner: desktopNoteDelivery.owner,
          ownerKey: desktopNoteDelivery.ownerKey,
          display: desktopNoteDelivery.display,
          onReadyWithEligibleTargets: () => {
            const current = get().agentSendPopoverTargetMode
            if (shouldReveal && current?.id === args.id && current.instanceId === instanceId) {
              get().revealWorktreeInSidebar(args.worktreeId, {
                behavior: 'auto',
                highlight: true,
                executionHostId: desktopNoteDelivery.display.hostId
              })
            }
          }
        })
        set({
          agentSendPopoverTargetMode: {
            ...args,
            noteDelivery: desktopNoteDelivery,
            instanceId,
            eligiblePaneKeys: [],
            disabledPaneKeys: {},
            status: 'open'
          }
        })
        return
      }
      const targets = deriveRunningAgentSendTargets(get(), args.worktreeId)
      const disabledPaneKeys: Record<string, string> = {}
      for (const target of targets) {
        if (target.status === 'disabled' && target.disabledReason) {
          disabledPaneKeys[target.paneKey] = target.disabledReason
        }
      }
      set({
        agentSendPopoverTargetMode: {
          ...args,
          noteDelivery: undefined,
          instanceId: createAgentSendTargetModeInstanceId(),
          eligiblePaneKeys: targets
            .filter((target) => target.status === 'eligible')
            .map((target) => target.paneKey),
          disabledPaneKeys,
          status: 'open'
        }
      })
      if (
        targets.some((target) => target.status === 'eligible') &&
        (previousMode?.id !== args.id || previousMode.worktreeId !== args.worktreeId)
      ) {
        get().revealWorktreeInSidebar(args.worktreeId, { behavior: 'auto', highlight: true })
      }
    },
    diffNotesSendMenuOpenRequest: null,
    openDiffNotesSendMenuForActiveWorktree: () => openDiffNotesSendMenuInActiveWorktree(set, get),
    consumeDiffNotesSendMenuOpenRequest: (request) => {
      const state = get()
      if (state.diffNotesSendMenuOpenRequest !== request) {
        return false
      }
      set({ diffNotesSendMenuOpenRequest: null })
      return (
        state.activeWorktreeId === request.worktreeId &&
        state.activeFileId === request.fileId &&
        editorViewTab(state, request.fileId)?.id === request.tabId
      )
    },
    closeAgentSendPopoverTargetMode: (id, instanceId) => {
      const current = get().agentSendPopoverTargetMode
      if (!current) {
        return
      }
      if (id && current.id !== id) {
        return
      }
      if (instanceId && current.instanceId !== instanceId) {
        return
      }
      if (current.noteDelivery) {
        disposeNoteTargetDiscoverySession(current.noteDelivery.sessionId)
      }
      set({ agentSendPopoverTargetMode: null })
    },
    sendPromptToSidebarAgentTarget: async (paneKey) => {
      const mode = get().agentSendPopoverTargetMode
      if (!mode || mode.status === 'sending') {
        return false
      }
      if (mode.source === 'diff-notes' && mode.noteDelivery) {
        return sendDesktopNoteBatchToSidebarTarget(set, get, mode, mode.noteDelivery, paneKey)
      }
      // An empty prompt has nothing to send: every note may already be on its way.
      if (!mode.prompt.trim()) {
        return false
      }
      if (mode.canSendPrompt && !mode.canSendPrompt()) {
        get().closeAgentSendPopoverTargetMode(mode.id, mode.instanceId)
        return false
      }

      const target = resolveRunningAgentSendTarget(get(), mode.worktreeId, paneKey)
      if (
        !target ||
        target.status !== 'eligible' ||
        (target.kind === 'terminal' && !target.ptyId)
      ) {
        // Why: eligibility can drop after the menu opened; keep the picker open (row title explains) rather than adding toast noise.
        return false
      }

      set((s) =>
        s.agentSendPopoverTargetMode?.id === mode.id &&
        s.agentSendPopoverTargetMode.instanceId === mode.instanceId
          ? {
              agentSendPopoverTargetMode: {
                ...s.agentSendPopoverTargetMode,
                status: 'sending',
                sendingPaneKey: paneKey,
                error: undefined
              }
            }
          : s
      )

      const agentType = runningAgentSendTargetAgentType(target)
      const label = formatAgentTypeLabel(agentType)
      // Reserve the captured notes before loading the delivery code.
      const sending = Promise.resolve()
        .then(async () => {
          const [, { sendMessageToAgent }] = await Promise.all([
            import('@/lib/agent-session/messaging/terminal/active-agent-note-send'),
            import('@/lib/agent-session/messaging/agent-message-send')
          ])
          return sendMessageToAgent({
            worktreeId: mode.worktreeId,
            prompt: mode.prompt,
            target: runningAgentMessageTarget(target)
          })
        })
        .catch(() => {
          console.error('Failed to send notes to sidebar agent target:', {
            code: 'runtime-unverifiable'
          })
          return { status: 'status-unavailable' as const, code: 'runtime-unverifiable' as const }
        })
        .then((sendResult) => {
          if (sendResult.status === 'sent') {
            mode.onPromptDelivered?.()
          }
          return sendResult
        })
      mode.onPromptHandedOff?.(sending)
      const result = await sending

      const stillCurrent = (): boolean => {
        const current = get().agentSendPopoverTargetMode
        return current?.id === mode.id && current.instanceId === mode.instanceId
      }

      if (result.status !== 'sent') {
        const message = activeAgentNotesSendFailureMessage(result.status, {
          explicitTarget: true,
          code: result.code
        })
        set((s) =>
          s.agentSendPopoverTargetMode?.id === mode.id &&
          s.agentSendPopoverTargetMode.instanceId === mode.instanceId
            ? {
                agentSendPopoverTargetMode: {
                  ...s.agentSendPopoverTargetMode,
                  status: 'error',
                  sendingPaneKey: undefined,
                  error: message
                }
              }
            : s
        )
        const { toast } = await import('sonner')
        if (!stillCurrent()) {
          return false
        }
        toast.error(
          translate('auto.store.slices.ui.53883b7bc3', "Couldn't send to {{value0}}", {
            value0: label
          }),
          { description: message }
        )
        return false
      }

      // Completed-send delivery/telemetry/toast outlive the picker; only closing it is scoped to this instance.
      const [{ toast }, { track }] = await Promise.all([
        import('sonner'),
        import('@/diagnostics/telemetry/telemetry')
      ])
      track('agent_prompt_sent', {
        agent_kind: agentKindForAgentType(agentType),
        launch_source: mode.launchSource,
        request_kind: 'followup'
      })
      toast.success(
        translate('auto.store.slices.ui.66e3bd7ce6', 'Sent to {{value0}}', { value0: label })
      )
      get().closeAgentSendPopoverTargetMode(mode.id, mode.instanceId)
      return true
    }
  }
}
