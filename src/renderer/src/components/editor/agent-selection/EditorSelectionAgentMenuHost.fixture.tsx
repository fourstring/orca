import { useEffect, useRef, useState } from 'react'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import { i18n } from '@/i18n/i18n'
import { getDefaultSettings } from '../../../../../shared/orca-profiles/constants'
import type { GlobalAgentTargetRecord } from '../../../../../shared/multi-window/global-agent-directory-types'
import { EditorSelectionAgentMenuHost } from './EditorSelectionAgentMenuHost'
import { registerCrossWindowAgentSelectionDeliverer } from './editor-selection-agent-delivery'
import {
  resetEditorSelectionAgentOverlayState,
  setFloatingSelectionOffer
} from './editor-selection-agent-menu-state'
import { formatCrossWindowEditorSelection } from './format-cross-window-editor-selection'

const CURRENT_WORKTREE_ID = 'wt-orca-main'
const ENGLISH_STORE = { settings: { ...getDefaultSettings('/tmp'), uiLanguage: 'en' as const } }

const FIXTURE_TARGETS: readonly GlobalAgentTargetRecord[] = [
  {
    targetKey: 'win_primary:tab-1:leaf-1',
    hostWindowId: 'win_primary',
    worktreeId: CURRENT_WORKTREE_ID,
    workspaceLabel: 'orca',
    branchName: 'feat/multi-window',
    executionHostId: null,
    kind: 'structured-chat',
    agentId: 'claude',
    displayTitle: 'Audit cross-window selection flow',
    tabId: 'tab-1',
    paneId: null,
    sessionId: 'session-1',
    activityState: 'working',
    inputBlockedReason: null,
    lastActiveAt: 1_700_000_000_000
  },
  {
    targetKey: 'win_primary:tab-2:leaf-2',
    hostWindowId: 'win_primary',
    worktreeId: CURRENT_WORKTREE_ID,
    workspaceLabel: 'orca',
    branchName: 'feat/multi-window',
    executionHostId: null,
    kind: 'tui-terminal',
    agentId: 'codex',
    displayTitle: 'Run keybinding audit',
    tabId: 'tab-2',
    paneId: 'leaf-2',
    sessionId: null,
    activityState: 'waiting',
    inputBlockedReason: 'Agent needs permission',
    lastActiveAt: 1_699_999_940_000
  },
  {
    targetKey: 'win_primary:tab-3:leaf-3',
    hostWindowId: 'win_primary',
    worktreeId: 'wt-payments',
    workspaceLabel: 'payments-api',
    branchName: 'fix/idempotency-key',
    executionHostId: null,
    kind: 'structured-chat',
    agentId: 'gemini',
    displayTitle: 'Verify webhook signature checks',
    tabId: 'tab-3',
    paneId: null,
    sessionId: 'session-3',
    activityState: 'idle',
    inputBlockedReason: null,
    lastActiveAt: 1_699_999_880_000
  }
]

const SAMPLE_SELECTION = formatCrossWindowEditorSelection({
  selectedText:
    'export function formatSelectionHeader(path: string, start: number, end: number) {\n  return `${path}:L${start}-L${end}`\n}',
  relativeFilePath: 'src/renderer/src/components/editor/agent-selection/format.ts',
  startLine: 53,
  endLine: 55,
  languageId: 'ts',
  side: 'original',
  sourceWorktreeId: CURRENT_WORKTREE_ID,
  executionHostId: null
})

function EditorSurfaceHarness(): React.JSX.Element {
  const selectedRangeRef = useRef<HTMLDivElement>(null)
  const [deliveredStatus, setDeliveredStatus] = useState<string | null>(null)

  useEffect(() => {
    const unregister = registerCrossWindowAgentSelectionDeliverer({
      deliverToTarget: async (request) => {
        const matched = FIXTURE_TARGETS.find((item) => item.targetKey === request.targetKey)
        setDeliveredStatus(
          `Delivered (${request.mode}) to ${matched?.displayTitle ?? request.targetKey}`
        )
        return { ok: true, targetKey: request.targetKey, mode: request.mode }
      },
      launchNewAgent: async (request) => {
        setDeliveredStatus(`Launched (${request.mode}) in ${request.worktreeId}`)
        return { ok: true, mode: request.mode }
      }
    })
    resetEditorSelectionAgentOverlayState()
    const rangeEl = selectedRangeRef.current
    if (rangeEl) {
      const rect = rangeEl.getBoundingClientRect()
      setFloatingSelectionOffer({
        ownerId: 'fixture:monaco',
        preferredSide: 'bottom',
        contextElement: rangeEl,
        rect: {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom
        },
        selection: SAMPLE_SELECTION,
        sourceWorktreeId: CURRENT_WORKTREE_ID
      })
    }
    return () => {
      unregister()
      resetEditorSelectionAgentOverlayState()
    }
  }, [])

  return (
    <div className="min-h-[460px] bg-background p-4">
      <div className="rounded-md border border-border bg-editor-surface p-3 font-mono text-xs leading-6 text-foreground">
        <div className="mb-2 flex items-center justify-between border-b border-border pb-1.5 font-sans text-2xs text-muted-foreground">
          <span>(base) src/renderer/src/components/editor/agent-selection/format.ts</span>
          <span>L53-L55</span>
        </div>
        {deliveredStatus ? (
          <div
            data-fixture-delivered-status="true"
            className="mb-2 rounded-sm border border-border bg-secondary px-2 py-1 font-sans text-2xs font-medium text-secondary-foreground"
          >
            {deliveredStatus}
          </div>
        ) : null}
        <div className="space-y-0.5 pt-2">
          <div className="px-2 text-muted-foreground">
            52 {'  '}const safePath = normalizeRelativePath(path)
          </div>
          <div ref={selectedRangeRef} className="space-y-0.5">
            <div className="rounded-xs bg-accent/80 px-2 font-medium text-foreground">
              53 {'  '}export function formatSelectionHeader(path: string, start: number, end:
              number) {'{'}
            </div>
            <div className="rounded-xs bg-accent/80 px-2 text-foreground">
              54 {'    '}return `${'{path}'}:L${'{start}'}-L${'{end}'}`
            </div>
            <div className="rounded-xs bg-accent/80 px-2 text-foreground">55 {'  }'}</div>
          </div>
          <div className="px-2 text-muted-foreground">56</div>
        </div>
      </div>
      <EditorSelectionAgentMenuHost targetsOverride={FIXTURE_TARGETS} />
    </div>
  )
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 140))

const ensureEnglish = (): void => {
  void i18n.changeLanguage('en')
}

export const floatingSelectionBar = defineFixture({
  width: 520,
  store: ENGLISH_STORE,
  setup: ensureEnglish,
  render: () => <EditorSurfaceHarness />
})

export const openedCrossWindowTargetMenu = defineFixture({
  width: 520,
  store: ENGLISH_STORE,
  setup: ensureEnglish,
  render: () => <EditorSurfaceHarness />,
  interact: async (frame: HTMLElement) => {
    await i18n.changeLanguage('en')
    await settle()
    const trigger = frame.ownerDocument.querySelector<HTMLButtonElement>(
      '[data-agent-selection-action="add-to-chat"]'
    )
    trigger?.click()
    await settle()
  }
})

export const openedSendModeFromBar = defineFixture({
  width: 520,
  store: ENGLISH_STORE,
  setup: ensureEnglish,
  render: () => <EditorSurfaceHarness />,
  interact: async (frame: HTMLElement) => {
    await i18n.changeLanguage('en')
    await settle()
    const trigger = frame.ownerDocument.querySelector<HTMLButtonElement>(
      '[data-agent-selection-action="send"]'
    )
    trigger?.click()
    await settle()
  }
})

export const keyboardNavSelectsTargetWithFewTargets = defineFixture({
  width: 520,
  store: ENGLISH_STORE,
  setup: ensureEnglish,
  render: () => <EditorSurfaceHarness />,
  interact: async (frame: HTMLElement) => {
    await i18n.changeLanguage('en')
    await settle()
    const doc = frame.ownerDocument
    const trigger = doc.querySelector<HTMLButtonElement>(
      '[data-agent-selection-action="add-to-chat"]'
    )
    trigger?.click()
    await settle()
    const menuContent = doc.querySelector<HTMLElement>(
      '[data-slot="cross-window-agent-send-menu-content"]'
    )
    if (!menuContent) {
      throw new Error('Expected CrossWindowAgentSendMenuContent to open')
    }
    if (menuContent.querySelector('input')) {
      throw new Error('Expected no search input when targets.length <= 8')
    }
    const target = doc.activeElement ?? menuContent
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await settle()
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await settle()
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await settle()
    const status = frame.querySelector('[data-fixture-delivered-status="true"]')?.textContent
    if (status !== 'Delivered (add-to-chat) to Verify webhook signature checks') {
      throw new Error(`Expected keyboard Enter delivery confirmation, got: ${String(status)}`)
    }
  }
})
