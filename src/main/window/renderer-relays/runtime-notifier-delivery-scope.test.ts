import { describe, expect, it } from 'vitest'
import {
  isRuntimeNotifierWorkbenchFanout,
  RUNTIME_NOTIFIER_DELIVERY_SCOPE
} from './runtime-notifier-delivery-scope'

const HOST_CATALOG_FANOUT_METHODS = [
  'automationsChanged',
  'worktreesChanged',
  'workspaceMetadataSet',
  'worktreeBaseStatus',
  'worktreeRemoteBranchConflict',
  'reposChanged',
  'botsChanged',
  'orchestrationSessionWorkersChanged',
  'mcpServersChanged',
  'accountSelectedElsewhere',
  'workspaceCleanupRunFinished'
] as const

describe('runtime-notifier-delivery-scope', () => {
  it('restricts workbench-fanout scope strictly to host-wide notices, never tab/terminal/browser acts', () => {
    const fanoutMethods = Object.entries(RUNTIME_NOTIFIER_DELIVERY_SCOPE)
      .filter(([, scope]) => scope === 'workbench-fanout')
      .map(([name]) => name)
      .sort()
    expect(fanoutMethods).toEqual([...HOST_CATALOG_FANOUT_METHODS].sort())
    expect(isRuntimeNotifierWorkbenchFanout('worktreesChanged')).toBe(true)
    expect(isRuntimeNotifierWorkbenchFanout('activateWorktree')).toBe(false)
    expect(isRuntimeNotifierWorkbenchFanout('createTerminal')).toBe(false)
    expect(isRuntimeNotifierWorkbenchFanout('revealTerminalSession')).toBe(false)
  })
})
