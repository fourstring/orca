import { useState } from 'react'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import { i18n } from '@/i18n/i18n'
import { MENU_SURFACE_CLASS } from '@/components/ui/menu-surface'
import { cn } from '@/lib/class-names'
import { getDefaultSettings } from '../../../../../shared/orca-profiles/constants'
import { CrossWindowAgentSendMenuContent } from './CrossWindowAgentSendMenuContent'
import type {
  CrossWindowSelectionDeliveryMode,
  GlobalAgentTargetRecord
} from '../../../../../shared/multi-window/global-agent-directory-types'

const CURRENT_WORKTREE_ID = 'wt-orca-main'

function makeTarget(
  index: number,
  overrides: Partial<GlobalAgentTargetRecord>
): GlobalAgentTargetRecord {
  return {
    targetKey: `target-${index}`,
    hostWindowId: 'win_primary',
    worktreeId: CURRENT_WORKTREE_ID,
    workspaceLabel: 'orca',
    branchName: 'feat/multi-window',
    executionHostId: null,
    kind: 'structured-chat',
    agentId: 'claude',
    displayTitle: `Agent ${index}`,
    tabId: `tab-${index}`,
    paneId: null,
    sessionId: `session-${index}`,
    activityState: 'idle',
    inputBlockedReason: null,
    lastActiveAt: 1_700_000_000_000 - index * 60_000,
    ...overrides
  }
}

const COMPACT_TARGETS: GlobalAgentTargetRecord[] = [
  makeTarget(1, {
    agentId: 'claude',
    kind: 'structured-chat',
    displayTitle: 'Refactor window registry',
    activityState: 'working'
  }),
  makeTarget(2, {
    agentId: 'codex',
    kind: 'tui-terminal',
    paneId: 'pane-2',
    displayTitle: 'Waiting on file permission check',
    activityState: 'waiting',
    inputBlockedReason: 'Agent needs permission'
  }),
  makeTarget(3, {
    worktreeId: 'wt-payments',
    workspaceLabel: 'payments-api',
    branchName: 'fix/idempotency-key',
    agentId: 'codex',
    kind: 'structured-chat',
    displayTitle: 'Audit webhook signature validation',
    activityState: 'idle'
  }),
  makeTarget(4, {
    worktreeId: 'wt-design-system',
    workspaceLabel: 'design-tokens-monorepo',
    branchName: 'feat/very-long-branch-name-truncation-check',
    agentId: 'gemini',
    kind: 'tui-terminal',
    paneId: 'pane-4',
    displayTitle: 'Generate contrast report across themes',
    activityState: 'working'
  }),
  makeTarget(5, {
    worktreeId: 'wt-infra',
    workspaceLabel: 'infra-terraform',
    branchName: 'chore/upgrade-eks-cluster',
    agentId: 'claude',
    kind: 'tui-terminal',
    paneId: 'pane-5',
    displayTitle: 'Plan staging cluster diff',
    activityState: 'blocked',
    inputBlockedReason: 'Agent may be waiting for approval'
  })
]

const MANY_WORKSPACE_TARGETS: GlobalAgentTargetRecord[] = [
  ...COMPACT_TARGETS,
  makeTarget(6, {
    agentId: 'opencode',
    kind: 'tui-terminal',
    paneId: 'pane-6',
    displayTitle: 'Check keybinding conflicts',
    activityState: 'idle'
  }),
  makeTarget(7, {
    worktreeId: 'wt-payments',
    workspaceLabel: 'payments-api',
    branchName: 'fix/idempotency-key',
    agentId: 'claude',
    kind: 'structured-chat',
    displayTitle: 'Add stripe-webhook replay tests',
    activityState: 'working'
  }),
  makeTarget(8, {
    worktreeId: 'wt-payments',
    workspaceLabel: 'payments-api',
    branchName: 'feat/ledger-reconciliation',
    agentId: 'gemini',
    kind: 'tui-terminal',
    paneId: 'pane-8',
    displayTitle: 'Compare settlement batch totals',
    activityState: 'idle'
  }),
  makeTarget(9, {
    worktreeId: 'wt-mobile',
    workspaceLabel: 'orca-mobile',
    branchName: 'feat/offline-queue',
    agentId: 'claude',
    kind: 'structured-chat',
    displayTitle: 'Sync pending drafts on reconnect',
    activityState: 'working'
  }),
  makeTarget(10, {
    worktreeId: 'wt-docs',
    workspaceLabel: 'developer-docs',
    branchName: 'docs/multi-window-guide',
    agentId: 'antigravity',
    kind: 'structured-chat',
    displayTitle: 'Update architecture diagrams',
    activityState: 'idle'
  }),
  makeTarget(11, {
    worktreeId: 'wt-cli',
    workspaceLabel: 'orca-cli',
    branchName: 'feat/windows-tray',
    agentId: 'aider',
    kind: 'tui-terminal',
    paneId: 'pane-11',
    displayTitle: 'Verify tray IPC commands',
    activityState: 'idle'
  }),
  makeTarget(12, {
    worktreeId: 'wt-cli',
    workspaceLabel: 'orca-cli',
    branchName: 'fix/pty-resize',
    agentId: 'codex',
    kind: 'tui-terminal',
    paneId: 'pane-12',
    displayTitle: 'Fix ConPTY resize race',
    activityState: 'working'
  })
]

function MenuFrame({
  targets,
  initialMode = 'add-to-chat'
}: {
  targets: readonly GlobalAgentTargetRecord[]
  initialMode?: CrossWindowSelectionDeliveryMode
}): React.JSX.Element {
  const [deliveryMode, setDeliveryMode] = useState<CrossWindowSelectionDeliveryMode>(initialMode)
  return (
    <div className="bg-background p-4">
      <div className={cn(MENU_SURFACE_CLASS, 'w-[340px]')}>
        <CrossWindowAgentSendMenuContent
          targets={targets}
          currentWorktreeId={CURRENT_WORKTREE_ID}
          deliveryMode={deliveryMode}
          onDeliveryModeChange={setDeliveryMode}
          onSelectTarget={() => {}}
          onRequestNewAgent={() => {}}
        />
      </div>
    </div>
  )
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 120))
const ENGLISH_STORE = { settings: { ...getDefaultSettings('/tmp'), uiLanguage: 'en' as const } }
const ensureEnglish = (): void => {
  void i18n.changeLanguage('en')
}

export const compactFewTargets = defineFixture({
  width: 372,
  store: ENGLISH_STORE,
  setup: ensureEnglish,
  render: () => <MenuFrame targets={COMPACT_TARGETS} initialMode="add-to-chat" />
})

export const manyWorkspacesSearchFiltered = defineFixture({
  width: 372,
  store: ENGLISH_STORE,
  setup: ensureEnglish,
  render: () => <MenuFrame targets={MANY_WORKSPACE_TARGETS} initialMode="add-to-chat" />,
  interact: async (frame: HTMLElement) => {
    await i18n.changeLanguage('en')
    const input = frame.querySelector<HTMLInputElement>('input')
    if (input) {
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        input,
        'payments'
      )
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await settle()
  }
})

export const sendModeEmpty = defineFixture({
  width: 372,
  store: ENGLISH_STORE,
  setup: ensureEnglish,
  render: () => <MenuFrame targets={[]} initialMode="send" />
})
