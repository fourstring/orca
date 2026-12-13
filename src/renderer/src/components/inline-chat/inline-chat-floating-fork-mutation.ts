import {
  chatAsksNoApprovals,
  type NativeChatAgent
} from '../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import { useAppStore } from '@/store'
import type { InlineChatFloatingWindowState } from '@/store/slices/inline-chat/inline-chat-store-types'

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
