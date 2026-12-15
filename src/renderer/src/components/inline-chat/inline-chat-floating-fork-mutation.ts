import { useCallback, useMemo } from 'react'
import {
  agentSessionContextFloorSequence,
  latestAgentSessionContextClearSequence
} from '../../../../shared/agent-session/conversation-context/agent-session-context-clear'
import {
  AGENT_SESSION_CREATE_FORK_RUNTIME_CAPABILITY,
  AGENT_SESSION_CREATE_FORK_ORIGINAL_RUNTIME_CAPABILITY
} from '../../../../shared/agent-session/lifecycle/operations/agent-session-create-capabilities'
import { rowsBesideStreamedText } from '../../../../shared/agent-session/view/structured-agent-session-streamed-text-rows'
import {
  nativeChatForkInventory,
  nativeChatForkSupport
} from '../../../../shared/native-chat/transcript/turns/native-chat-fork-offer'
import {
  chatAsksNoApprovals,
  type NativeChatAgent
} from '../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import type {
  InlineChatDeleteRefusedReason,
  InlineChatDeleteResult
} from '../../../../shared/inline-chat/inline-chat-types'
import type { NativeChatForkSurface } from '@/components/native-chat/messages/actions/use-native-chat-fork'
import type { useStructuredAgentSession } from '@/components/native-chat/session/structured/use-structured-agent-session'
import type { InlineChatCopy } from '@/i18n/inline-chat-copy'
import { useHostStructuredAgent } from '@/runtime/native-chat/agent-catalogs/use-host-structured-agent'
import { useStructuredAgentSessionHostCapabilityState } from '@/runtime/native-chat/host-capabilities/structured-agent-session-host-capability'
import { useAppStore } from '@/store'
import type { InlineChatFloatingWindowState } from '@/store/slices/inline-chat/inline-chat-store-types'
import type { InlineChatConversationProps } from './InlineChatConversationPane'
import type { InlineChatDrawerActionsParams } from './inline-chat-drawer-types'
import { captureLiveInlineChatSurfaceSelection } from './inline-chat-surface-registry'

export function buildInlineChatBranchAgentFields(agent: NativeChatAgent | null) {
  return agent && !chatAsksNoApprovals(agent)
    ? { agent, permissionMode: 'ask' as const }
    : { agent: agent ?? undefined }
}

export async function runInlineChatForkMutation(args: {
  readonly isForeignWorktree: boolean
  readonly throughItemId: string | undefined
  readonly params: {
    readonly worktree: string
    readonly sourceThreadId: string
    readonly clientOperationId: string
  }
  readonly branchAgentFields: ReturnType<typeof buildInlineChatBranchAgentFields>
  readonly options: {
    readonly hostId: InlineChatFloatingWindowState['hostId']
    readonly selectForkIf: () => boolean
  }
  readonly onError: (cause: unknown) => void
  readonly onFinally: () => void
}): Promise<void> {
  try {
    const state = useAppStore.getState()
    if (args.isForeignWorktree) {
      await state.branchInlineChatInWorkspace(
        { ...args.params, throughItemId: args.throughItemId, ...args.branchAgentFields },
        args.options
      )
    } else if (args.throughItemId) {
      await state.forkInlineChat(
        { ...args.params, throughItemId: args.throughItemId },
        args.options
      )
    }
  } catch (cause) {
    args.onError(cause)
  } finally {
    args.onFinally()
  }
}

export async function runDrawerMutationWithFinally<T>(args: {
  readonly run: () => Promise<T>
  readonly onError: (error: unknown) => T
  readonly onFinally: () => void
}): Promise<T> {
  try {
    return await args.run()
  } catch (error) {
    return args.onError(error)
  } finally {
    args.onFinally()
  }
}

export function captureDrawerLiveSelection(params: InlineChatDrawerActionsParams) {
  return params.captureLiveSelection
    ? params.captureLiveSelection()
    : captureLiveInlineChatSurfaceSelection({
        fileId: params.fileId,
        viewStateId: params.viewStateId,
        sectionKey: params.sectionKey,
        allowedSides: params.allowedSelectionSides,
        preferredSide: 'modified'
      })
}

const DELETE_REFUSED_REASONS = new Set<string>(['unavailable', 'group', 'home', 'workers'])

function isDeleteRefusedReasonValue(value: unknown): value is InlineChatDeleteRefusedReason {
  return typeof value === 'string' && DELETE_REFUSED_REASONS.has(value.trim().toLowerCase())
}

function isStructuredDeleteRefusalError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false
  }
  const outcome = 'outcome' in error ? error.outcome : undefined
  if (outcome === 'refused') {
    return true
  }
  const reason = 'reason' in error ? error.reason : undefined
  return isDeleteRefusedReasonValue(reason)
}

function isDeleteRefusalMessage(message: string): boolean {
  const normalized = message.trim().toLowerCase()
  if (DELETE_REFUSED_REASONS.has(normalized)) {
    return true
  }
  if (normalized.includes('active turn')) {
    return true
  }
  return normalized.includes('delete') && normalized.includes('refused')
}

export function isInlineChatDeleteRefusedResult(
  result: InlineChatDeleteResult | void
): result is Extract<InlineChatDeleteResult, { outcome: 'refused' }> {
  return result !== undefined && result.outcome === 'refused'
}

export function extractInlineChatActionError(error: unknown): string | null {
  if (error instanceof Error) {
    const trimmed = error.message.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof error === 'string') {
    const trimmed = error.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  return null
}

export function formatInlineChatDeleteError(error: unknown, copy: InlineChatCopy): string {
  if (isStructuredDeleteRefusalError(error)) {
    return copy.deleteRefused
  }
  const message = extractInlineChatActionError(error)
  if (message === null || isDeleteRefusalMessage(message)) {
    return copy.deleteRefused
  }
  return message
}

export function useInlineChatForkSurface(
  { target, agent, onFork, pendingFork, thread, win }: InlineChatConversationProps,
  controller: ReturnType<typeof useStructuredAgentSession>
): NativeChatForkSurface | undefined {
  const host = useStructuredAgentSessionHostCapabilityState(
    target,
    AGENT_SESSION_CREATE_FORK_RUNTIME_CAPABILITY
  )
  const inherited = useStructuredAgentSessionHostCapabilityState(
    target,
    AGENT_SESSION_CREATE_FORK_ORIGINAL_RUNTIME_CAPABILITY,
    true
  )
  const registered = useHostStructuredAgent(target, agent)
  const structure = rowsBesideStreamedText(controller.journalItems)
  const inventory = useMemo(() => nativeChatForkInventory(structure), [structure])
  const contextFloorSequence = Math.max(
    latestAgentSessionContextClearSequence(structure),
    agentSessionContextFloorSequence(controller.contextFloor, controller.epoch)
  )
  const { forkSupport, forkScope } = controller
  const foreign = thread?.isForeignWorktree
  const historyOnly = win.mode === 'thread' && win.historyOnly === true
  const support = useMemo(
    () =>
      historyOnly
        ? ({ kind: 'none' } as const)
        : foreign
          ? ({ kind: 'known', fork: 'checkpoint' } as const)
          : nativeChatForkSupport(host, registered, forkSupport, inherited, forkScope),
    [historyOnly, foreign, host, registered, forkSupport, inherited, forkScope]
  )
  const request = useCallback<NativeChatForkSurface['request']>(
    async (itemId) => {
      if (support.kind === 'known' && !pendingFork && inventory.forkableItemIds.has(itemId)) {
        await onFork(itemId)
      }
      return undefined
    },
    [inventory.forkableItemIds, onFork, pendingFork, support.kind]
  )
  const rowAction = useMemo(
    () => (support.kind === 'none' ? undefined : { support, pendingItemId: pendingFork, request }),
    [support, pendingFork, request]
  )
  return useMemo(
    () => (rowAction ? { ...inventory, ...rowAction, rowAction, contextFloorSequence } : undefined),
    [inventory, rowAction, contextFloorSequence]
  )
}
