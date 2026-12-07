import type { RuntimeNotifier } from '../../runtime/client/events/runtime-notifier-contract'

export type RuntimeNotifierMethod = keyof RuntimeNotifier
export type RuntimeNotifierDeliveryScope = 'primary-command' | 'workbench-fanout'

export const RUNTIME_NOTIFIER_DELIVERY_SCOPE: Record<
  RuntimeNotifierMethod,
  RuntimeNotifierDeliveryScope
> = {
  automationsChanged: 'workbench-fanout',
  worktreesChanged: 'workbench-fanout',
  workspaceMetadataSet: 'workbench-fanout',
  worktreeBaseStatus: 'workbench-fanout',
  worktreeRemoteBranchConflict: 'workbench-fanout',
  reposChanged: 'workbench-fanout',
  botsChanged: 'workbench-fanout',
  orchestrationSessionWorkersChanged: 'workbench-fanout',
  mcpServersChanged: 'workbench-fanout',
  accountSelectedElsewhere: 'workbench-fanout',
  workspaceCleanupRunFinished: 'workbench-fanout',
  browserProfilesChanged: 'primary-command',
  peerMailReturned: 'primary-command',
  restartOffersChanged: 'primary-command',
  sleepingMailChanged: 'primary-command',
  applyAgentPaneActivity: 'primary-command',
  activateWorktree: 'primary-command',
  createTerminal: 'primary-command',
  revealTerminalSession: 'primary-command',
  publishAgentLaunchTab: 'primary-command',
  agentLaunchPaneVerdict: 'primary-command',
  rememberLaunchRecipe: 'primary-command',
  resolveLegacyWorkerTerminalRecovery: 'primary-command',
  splitTerminal: 'primary-command',
  renameTerminal: 'primary-command',
  setPaneTitle: 'primary-command',
  focusTerminal: 'primary-command',
  revealTerminalPane: 'primary-command',
  focusEditorTab: 'primary-command',
  closeSessionTab: 'primary-command',
  moveSessionTab: 'primary-command',
  movePaneToNewTab: 'primary-command',
  openFile: 'primary-command',
  revealEditorTab: 'primary-command',
  openDiff: 'primary-command',
  closeTerminal: 'primary-command',
  closeTerminalPane: 'primary-command',
  closeTerminalTab: 'primary-command',
  workspaceSleepChanged: 'primary-command',
  resumeSleepingAgents: 'primary-command',
  terminalFitOverrideChanged: 'primary-command',
  terminalDriverChanged: 'primary-command',
  nativeChatLaunchDraftResolved: 'primary-command',
  startupDraftNotPasted: 'primary-command',
  browserDriverChanged: 'primary-command',
  browserRemoteViewersChanged: 'primary-command',
  clientHostedBrowserRowsChanged: 'primary-command'
}

export function isRuntimeNotifierWorkbenchFanout(method: RuntimeNotifierMethod): boolean {
  return RUNTIME_NOTIFIER_DELIVERY_SCOPE[method] === 'workbench-fanout'
}
