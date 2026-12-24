import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { workspaceIdentityOf } from '../../../../shared/window-ownership/window-claims'
import type {
  OwnershipReleaseRequest,
  OwnershipReleaseResponse,
  OwnershipReleaseSettledNotice
} from '../../../../shared/window-ownership/window-ownership-contracts'

vi.mock('@/store/index', () => ({
  useAppStore: {
    getState: () => ({
      openFiles: [],
      tabsByWorktree: {
        'repo::/w1': [{ id: 'tab-1', ptyId: 'pty-1' }]
      },
      unifiedTabsByWorktree: {},
      terminalLayoutsByTabId: {}
    })
  }
}))

vi.mock('@/components/editor/save/flush/editor-pending-flush', () => ({
  flushClosingEditorBuffers: vi.fn(),
  flushEditorFrames: vi.fn(async () => true),
  hasEditorFrameFlush: vi.fn(() => false)
}))

vi.mock('@/lib/simulator/tabs/simulator-pane-shutdown-timers', () => ({
  cancelPendingSimulatorPaneShutdown: vi.fn()
}))

import {
  installNativeChatDraftRecord,
  nextSavedAt
} from '@/components/native-chat/drafts/native-chat-composer-draft-memory'
import { persistNativeChatComposerDraft } from '@/components/native-chat/drafts/native-chat-composer-draft-persistence'
import {
  createMemoryNativeChatComposerDraftStorage,
  setNativeChatComposerDraftStorageForTests
} from '@/components/native-chat/drafts/native-chat-composer-draft-storage'
import { clearNativeChatComposerDraftsForTests } from '@/components/native-chat/drafts/native-chat-draft-reset'
import { captureOwnershipHeldInput } from './pty-ownership-release-hold'
import { installWindowOwnershipReleaseListener } from './window-ownership-release-listener'
import {
  discardIsolatedDraft,
  isolateEditorDraft,
  isolatedDrafts
} from '../workspace-layout/frames/editor-draft-quarantine'

describe('window ownership release listener draft flush budget', () => {
  let onReleaseHandler: ((request: OwnershipReleaseRequest) => void) | null = null
  let onReleaseAbortedHandler: ((payload: { transferId: string }) => void) | null = null
  let onReleaseSettledHandler: ((notice: OwnershipReleaseSettledNotice) => void) | null = null
  let replies: OwnershipReleaseResponse[] = []
  let replayedWrites: { ptyId: string; data: string }[] = []
  let dispose: (() => void) | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    onReleaseHandler = null
    onReleaseAbortedHandler = null
    onReleaseSettledHandler = null
    replies = []
    replayedWrites = []
    vi.stubGlobal('window', {
      api: {
        ownership: {
          onRelease: (cb: (request: OwnershipReleaseRequest) => void) => {
            onReleaseHandler = cb
            return () => {
              onReleaseHandler = null
            }
          },
          onReleaseAborted: (cb: (payload: { transferId: string }) => void) => {
            onReleaseAbortedHandler = cb
            return () => {
              onReleaseAbortedHandler = null
            }
          },
          onReleaseSettled: (cb: (notice: OwnershipReleaseSettledNotice) => void) => {
            onReleaseSettledHandler = cb
            return () => {
              onReleaseSettledHandler = null
            }
          },
          onMoved: () => () => {},
          replyReleased: (response: OwnershipReleaseResponse) => {
            replies.push(response)
          }
        },
        pty: {
          write: (ptyId: string, data: string) => {
            replayedWrites.push({ ptyId, data })
          }
        }
      }
    })
    clearNativeChatComposerDraftsForTests()
    setNativeChatComposerDraftStorageForTests(createMemoryNativeChatComposerDraftStorage())
  })

  afterEach(() => {
    dispose?.()
    dispose = null
    clearNativeChatComposerDraftsForTests()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('marks flushIncomplete when draft flush exceeds the budget while still delivering held input', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      let resolveFlush!: () => void
      dispose = installWindowOwnershipReleaseListener({
        flushPendingSessionWrite: () =>
          new Promise<void>((resolve) => {
            resolveFlush = resolve
          }),
        flushBudgetMs: 100
      })

      onReleaseHandler?.({
        transferId: 'tx-slow',
        workspaces: [workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, 'repo::/w1')]
      })
      expect(captureOwnershipHeldInput('pty-1', 'typed-while-flushing', 'driving')).toBe(true)

      await vi.advanceTimersByTimeAsync(100)

      expect(replies).toEqual([
        {
          transferId: 'tx-slow',
          heldInput: { 'pty-1': [{ data: 'typed-while-flushing', inputKind: 'driving' }] },
          flushIncomplete: true
        }
      ])

      // Clean up the hold when main aborts the transfer.
      onReleaseAbortedHandler?.({ transferId: 'tx-slow' })
      resolveFlush()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('omits flushIncomplete when all flush lanes settle within budget', async () => {
    dispose = installWindowOwnershipReleaseListener({
      flushPendingSessionWrite: async () => {},
      flushBudgetMs: 100
    })

    onReleaseHandler?.({
      transferId: 'tx-fast',
      workspaces: [workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, 'repo::/w1')]
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(replies).toEqual([{ transferId: 'tx-fast', heldInput: {} }])
  })

  it('marks flushIncomplete when a chat draft write is refused by storage', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const storage = createMemoryNativeChatComposerDraftStorage()
      storage.refuseWrites = true
      setNativeChatComposerDraftStorageForTests(storage)

      installNativeChatDraftRecord('scope-refused', {
        text: 'do not lose this unsaved prompt',
        images: [],
        savedAt: nextSavedAt()
      })
      persistNativeChatComposerDraft('scope-refused', 'deferred')

      dispose = installWindowOwnershipReleaseListener({
        flushPendingSessionWrite: async () => {},
        flushBudgetMs: 100
      })

      onReleaseHandler?.({
        transferId: 'tx-refused-draft',
        workspaces: [workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, 'repo::/w1')]
      })
      await vi.advanceTimersByTimeAsync(0)

      expect(replies).toEqual([
        {
          transferId: 'tx-refused-draft',
          heldInput: {},
          flushIncomplete: true
        }
      ])
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('vetoes unclaimed window close when isolated drafts are present and allows it once cleared', async () => {
    dispose = installWindowOwnershipReleaseListener({
      flushPendingSessionWrite: async () => {},
      flushBudgetMs: 100
    })
    const file = {
      id: '/w1/iso.ts',
      filePath: '/w1/iso.ts',
      relativePath: 'iso.ts',
      worktreeId: 'repo::/w1',
      language: 'typescript',
      mode: 'edit' as const,
      isDirty: true
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: isolateEditorDraft reads only openFiles/editorDrafts/buffer maps
    const state = {
      openFiles: [file],
      editorDrafts: { [file.id]: 'isolated-only-copy' },
      editorBufferIdOf: {},
      editorBufferViews: {},
      repos: [],
      worktreesByRepo: {}
    } as unknown as Parameters<typeof isolateEditorDraft>[0]
    isolateEditorDraft(
      state,
      {
        id: 'tab-iso',
        entityId: file.id,
        worktreeId: 'repo::/w1',
        groupId: 'g-1',
        contentType: 'editor',
        label: 'iso.ts',
        isPinned: false,
        isPreview: false,
        sortOrder: 0,
        createdAt: 1,
        customLabel: null,
        color: null
      },
      { ...state, openFiles: [], editorDrafts: {} }
    )
    try {
      onReleaseHandler?.({
        transferId: 'tx-unclaimed-blocked',
        workspaces: [],
        windowClose: 'check-unclaimed'
      })
      await Promise.resolve()
      expect(replies).toEqual([
        { transferId: 'tx-unclaimed-blocked', heldInput: {}, flushIncomplete: true }
      ])

      for (const draft of isolatedDrafts()) {
        discardIsolatedDraft(draft)
      }
      onReleaseHandler?.({
        transferId: 'tx-unclaimed-clear',
        workspaces: [],
        windowClose: 'check-unclaimed'
      })
      await Promise.resolve()
      expect(replies.at(-1)).toEqual({
        transferId: 'tx-unclaimed-clear',
        heldInput: {},
        flushIncomplete: false
      })
    } finally {
      for (const draft of isolatedDrafts()) {
        discardIsolatedDraft(draft)
      }
    }
  })

  it('replays held PTY input and settles cleanly when desktop reports an unconfirmed release outcome (Item 8)', async () => {
    dispose = installWindowOwnershipReleaseListener({
      flushPendingSessionWrite: async () => {},
      flushBudgetMs: 100
    })
    onReleaseHandler?.({
      transferId: 'tx-unconfirmed',
      workspaces: [workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, 'repo::/w1')]
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(captureOwnershipHeldInput('pty-1', 'still-typing', 'driving')).toBe(true)
    onReleaseSettledHandler?.({ transferId: 'tx-unconfirmed', outcome: 'unconfirmed' })
    expect(replayedWrites).toEqual([{ ptyId: 'pty-1', data: 'still-typing' }])
  })
})
