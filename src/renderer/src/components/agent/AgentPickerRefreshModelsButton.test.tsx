// @vitest-environment happy-dom

import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { TooltipProvider } from '@/components/ui/tooltip'
import { InlineChatComposer } from '@/components/inline-chat/InlineChatComposer'
import {
  inlineChatDraftSelection,
  nextInlineChatPermissionForAgent
} from '@/components/inline-chat/InlineChatDraftAgentPicker'
import { InlineChatFloatingWindow } from '@/components/inline-chat/InlineChatFloatingWindow'
import { submitInlineChat } from '@/components/inline-chat/send'
import { useAppStore } from '@/store'
import type { InlineChatFloatingDraftWindowState } from '@/store/slices/inline-chat/store-types'
import { AgentLaunchSetupPanel } from './AgentLaunchSetupPanel'
import { readAgentLaunchPickerPlacement } from './agent-launch-picker-placement'
import type {
  AgentPickerDraft,
  AgentPickerEntry
} from '../../../../shared/agent-launch/picker/agent-launch-picker'

afterEach(cleanup)

const model = (id: string) => ({ id, label: id, isDefault: false, efforts: [] })
const ENTRY: AgentPickerEntry = {
  agent: 'antigravity',
  label: 'Antigravity',
  rows: [{ kind: 'cli', agent: 'antigravity', chat: true }],
  surfaces: ['chat', 'terminal'],
  defaultSurface: 'chat',
  terminal: {},
  structured: {},
  catalog: { origin: 'probe', fetchedAt: 1, models: [model('gemini-4-neon'), model('gpt-oss')] },
  catalogRead: 'settled',
  ownerKey: 'refresh-keys'
}
const DRAFT: AgentPickerDraft = {
  agent: 'antigravity',
  surface: 'chat',
  choices: { model: 'gemini-4-neon' }
}

it('Enter on the focused Refresh button refreshes instead of using the highlighted current model', () => {
  const onUse = vi.fn()
  render(
    <TooltipProvider>
      <AgentLaunchSetupPanel
        entry={ENTRY}
        draft={DRAFT}
        getDraft={() => DRAFT}
        onDraftChange={() => {}}
        onUse={onUse}
      />
    </TooltipProvider>
  )
  expect(document.querySelector('[cmdk-item][data-selected="true"][data-current="true"]')).not.toBe(
    null
  )
  const refresh = screen.getByRole('button', { name: 'Refresh models' })
  refresh.focus()
  fireEvent.keyDown(refresh, { key: 'Enter' })
  expect(onUse).not.toHaveBeenCalled()
  // Refreshing: the button spins and waits for the listing.
  expect(refresh).toHaveProperty('disabled', true)
})

it('places inline floating-window pickers within an enclosing dialog boundary without hardcoding top at the dialog ceiling', () => {
  const dialog = document.createElement('div')
  dialog.dataset.slot = 'dialog-content'
  const floating = document.createElement('div')
  floating.dataset.slot = 'inline-chat-floating-window'
  const trigger = document.createElement('button')
  floating.append(trigger)
  dialog.append(floating)
  document.body.append(dialog)
  try {
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 50, 800, 700))
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 140, 180, 24))
    expect(readAgentLaunchPickerPlacement(trigger, 12, true)).toEqual({
      side: 'bottom',
      maxHeight: 574,
      boundary: dialog
    })
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 700, 180, 24))
    expect(readAgentLaunchPickerPlacement(trigger, 12, true)).toEqual({
      side: 'top',
      maxHeight: 638,
      boundary: dialog
    })
  } finally {
    dialog.remove()
  }
})

it('propagates Quick Chat AgentLaunchPicker model/options selection and closes its dropdown on Escape before Quick Chat or an enclosing Dialog', async () => {
  const prevState = useAppStore.getState()
  const createInlineChat = vi.fn().mockResolvedValue({
    anchor: {
      anchorId: 'anchor-1',
      anchorKind: 'folder',
      uncommittedSource: null,
      originCommitSha: null,
      originCommitSubject: null,
      originCommitTimestamp: null,
      baseCommitSha: null,
      anchorFilePath: 'src/index.ts',
      originalRange: { startLine: 1, startCol: 1, endLine: 1, endCol: 5 },
      selectedRawText: 'code',
      selectedVisibleText: null,
      visibleTextOccurrence: null,
      mdBlockStartLine: null,
      mdBlockEndLine: null,
      isFromHistoricalCommit: false,
      isAncestorCommit: true,
      resolution: {
        kind: 'anchored',
        currentStartLine: 1,
        currentStartCol: 1,
        currentEndLine: 1,
        currentEndCol: 5
      },
      threads: []
    },
    thread: {
      threadId: 'thread-1',
      anchorId: 'anchor-1',
      sessionId: 'session-1',
      parentThreadId: null,
      forkSourceItemId: null,
      forkKind: 'root',
      originWorkspaceId: 'folder:ws',
      originWorktreeIdentityKey: 'folder:ws',
      isForeignWorktree: false,
      agentId: 'codex',
      supportsPermissionMode: true,
      liveState: 'idle',
      title: 'Explain code',
      messageCount: 1,
      createdAt: 1,
      updatedAt: 1
    }
  })
  const draftWin: InlineChatFloatingDraftWindowState = {
    mode: 'draft',
    draftId: 'draft-1',
    composerId: 'comp-1',
    hostId: 'local',
    worktree: 'id:folder:ws',
    worktreeId: 'folder:ws',
    fileId: null,
    filePath: 'src/index.ts',
    viewTarget: { kind: 'folder' },
    resolutionKey: null,
    surfaceKind: 'monaco-file',
    anchorRect: null,
    existingAnchorId: 'anchor-1',
    range: { startLine: 1, startCol: 1, endLine: 1, endCol: 5 },
    selectedRawText: 'code',
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    mdBlockStartLine: null,
    mdBlockEndLine: null,
    languageId: 'typescript',
    isDiffOriginalSide: false,
    composer: {
      text: 'Explain code',
      paths: [],
      agent: 'claude',
      permission: 'accept-edits'
    }
  }
  useAppStore.setState({
    detectedAgentIds: ['claude', 'codex'],
    ensureDetectedAgents: vi.fn().mockResolvedValue(['claude', 'codex']),
    ensureAllDetectedAgents: vi.fn().mockResolvedValue(['claude', 'codex']),
    folderWorkspaces: [
      {
        id: 'ws',
        projectGroupId: 'pg-1',
        name: 'ws',
        folderPath: '/tmp/ws',
        linkedTask: null,
        comment: '',
        isArchived: false,
        isUnread: false,
        isPinned: false,
        sortOrder: 0,
        lastActivityAt: 1,
        createdAt: 1,
        updatedAt: 1
      }
    ],
    inlineChatFloatingWindow: draftWin,
    createInlineChat
  })

  const onDialogOpenChange = vi.fn()
  const onWindowClose = vi.fn()
  const previousApi: typeof window.api | undefined = window.api
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      preflight: {
        detectAgents: vi.fn().mockResolvedValue(['claude', 'codex'])
      },
      agentSession: {
        listModels: vi.fn().mockResolvedValue({ origin: 'unknown', models: [] })
      },
      cli: {
        getLaunchSupport: vi.fn().mockResolvedValue({ supported: false })
      }
    }
  })

  try {
    function Harness() {
      const liveWin =
        useAppStore((s) =>
          s.inlineChatFloatingWindow?.mode === 'draft' ? s.inlineChatFloatingWindow : null
        ) ?? draftWin
      const activeAgent = liveWin.composer?.agent ?? 'claude'
      const [anchorEl, setAnchorEl] = useState<HTMLDivElement | null>(null)
      return (
        <TooltipProvider>
          <Dialog open onOpenChange={onDialogOpenChange}>
            <DialogContent>
              <DialogTitle>PR Inspect</DialogTitle>
              <div ref={setAnchorEl} />
              {anchorEl ? (
                <InlineChatFloatingWindow
                  open
                  anchorElement={anchorEl}
                  geometry={{ width: 360, height: 280, x: 40, y: 40 }}
                  sessionBoundaryKey="draft:draft-1"
                  header={<div>Quick chat</div>}
                  onGeometryChange={() => {}}
                  onClose={onWindowClose}
                >
                  <InlineChatComposer
                    win={liveWin}
                    agent={activeAgent}
                    target={{ kind: 'local' }}
                  />
                </InlineChatFloatingWindow>
              ) : null}
            </DialogContent>
          </Dialog>
        </TooltipProvider>
      )
    }

    render(<Harness />)
    const trigger = document.querySelector<HTMLElement>('[data-agent-launch-picker-trigger="true"]')
    expect(trigger).not.toBeNull()
    fireEvent.pointerDown(trigger!, { button: 0, ctrlKey: false })

    await waitFor(() => {
      expect(document.querySelector('[data-agent-launch-picker="true"]')).not.toBeNull()
    })
    const dialogContent = document.querySelector('[data-slot="dialog-content"]')!
    const pickerContent = document.querySelector('[data-agent-launch-picker="true"]')!
    expect(dialogContent.contains(pickerContent)).toBe(true)

    // Clicking another agent tab inside the dropdown keeps both Quick Chat and Dialog open and resets incompatible permission.
    const codexTab = Array.from(pickerContent.querySelectorAll<HTMLElement>('[role="tab"]')).find(
      (tab) => /codex/i.test(tab.getAttribute('aria-label') ?? tab.textContent ?? '')
    )
    expect(codexTab).toBeDefined()
    fireEvent.click(codexTab!)
    expect(onWindowClose).not.toHaveBeenCalled()
    expect(onDialogOpenChange).not.toHaveBeenCalled()
    expect(useAppStore.getState().inlineChatFloatingWindow?.composer).toMatchObject({
      agent: 'codex',
      permission: 'ask',
      model: undefined,
      options: undefined
    })

    // First Escape closes only the AgentLaunchPicker dropdown, leaving Quick Chat and Dialog open.
    const searchInput = pickerContent.querySelector<HTMLElement>('[cmdk-input]') ?? pickerContent
    fireEvent.keyDown(searchInput, { key: 'Escape', code: 'Escape' })
    await waitFor(() => {
      expect(document.querySelector('[data-agent-launch-picker="true"]')).toBeNull()
    })
    expect(onWindowClose).not.toHaveBeenCalled()
    expect(onDialogOpenChange).not.toHaveBeenCalled()

    // Second Escape closes Quick Chat without dismissing the enclosing Dialog.
    const textarea = document.querySelector<HTMLElement>(
      'textarea[data-native-chat-prompt-editor="true"]'
    )!
    await act(async () => {
      textarea.focus()
    })
    await waitFor(() => {
      expect(
        document.querySelector('[data-slot="inline-chat-enclosing-dialog-escape-shield"]')
      ).not.toBeNull()
    })
    fireEvent.keyDown(textarea, { key: 'Escape', code: 'Escape' })
    expect(onWindowClose).toHaveBeenCalledTimes(1)
    expect(onDialogOpenChange).not.toHaveBeenCalled()

    // Verify full model + effort + serviceTier selection propagation into createInlineChat & firstMessage.
    expect(nextInlineChatPermissionForAgent('codex', 'full-access')).toBe('full-access')
    expect(nextInlineChatPermissionForAgent('codex', 'accept-edits')).toBe('ask')
    const configuredComposer = {
      text: 'Explain code',
      paths: [],
      agent: 'codex' as const,
      permission: 'full-access' as const,
      model: 'gpt-5.4',
      options: { effort: 'high', serviceTier: 'fast' }
    }
    expect(inlineChatDraftSelection(configuredComposer)).toEqual({
      model: 'gpt-5.4',
      effort: 'high',
      serviceTier: 'fast'
    })
    const configuredWin = { ...draftWin, composer: configuredComposer }
    useAppStore.setState({ inlineChatFloatingWindow: configuredWin })
    await submitInlineChat(configuredWin, configuredComposer)
    expect(createInlineChat).toHaveBeenCalledTimes(1)
    expect(createInlineChat.mock.calls[0]?.[0]).toMatchObject({
      agent: 'codex',
      permissionMode: 'full-access',
      selection: { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
      firstMessage: {
        selection: { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' }
      }
    })
  } finally {
    cleanup()
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: previousApi
    })
    useAppStore.setState(prevState)
  }
})
