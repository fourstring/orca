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
import type { NativeChatForkSurface } from '@/components/native-chat/messages/actions/use-native-chat-fork'
import type { useStructuredAgentSession } from '@/components/native-chat/session/structured/use-structured-agent-session'
import { useHostStructuredAgent } from '@/runtime/native-chat/agent-catalogs/use-host-structured-agent'
import { useStructuredAgentSessionHostCapabilityState } from '@/runtime/native-chat/host-capabilities/structured-agent-session-host-capability'
import type { InlineChatConversationProps } from './InlineChatConversationPane'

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
