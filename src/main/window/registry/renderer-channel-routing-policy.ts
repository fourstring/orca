export type RendererChannelRoutingMode = 'primary-only' | 'workbench-fanout'

const WORKBENCH_FANOUT_RENDERER_CHANNELS = [
  'ui:stateChanged',
  'gh:workItemMutated',
  'worktrees:branchAutoRenameAttempt',
  'app:profileStateSaveDelayChanged',
  'gh:prRefreshEvent'
] as const

const WORKBENCH_FANOUT_CHANNEL_SET: ReadonlySet<string> = new Set<string>(
  WORKBENCH_FANOUT_RENDERER_CHANNELS
)

// Unclassified trusted-UI channels fail closed to primary-only so new commands never leak to auxiliary windows.
export function getRendererChannelRoutingMode(channel: string): RendererChannelRoutingMode {
  return WORKBENCH_FANOUT_CHANNEL_SET.has(channel) ? 'workbench-fanout' : 'primary-only'
}
