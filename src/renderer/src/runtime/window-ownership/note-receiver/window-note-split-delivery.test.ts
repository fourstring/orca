// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { applyDiffCommentWrite } from '../../../../../shared/file-review/diff-comment-mutation'
import type { WindowRequest } from '../../../../../shared/window-ownership/window-request'
import { setWindowOwnershipSnapshot } from '@/lib/workspace/ownership/window-ownership-client'
import { clearRuntimeCompatibilityCache } from '@/runtime/rpc/compatibility/runtime-compatibility-cache'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { useAppStore } from '@/store/index'
import { captureNoteDeliveryBatch } from '../note-source/note-source-batch'
import { deliverCapturedNoteBatch } from '../note-source/note-source-deliver'
import {
  getNoteDeliveryStatus,
  resetNoteReservationClientForTests,
  subscribeOwnerReservationBucket
} from '../note-source/note-source-reservations-store'
import {
  acquireNoteTargetDiscoverySession,
  findDesktopNoteTargetBySelectionKey,
  getNoteTargetDiscoverySnapshot,
  isDesktopNoteTargetSelectable,
  resetNoteTargetDiscoverySessionsForTests,
  subscribeNoteTargetDiscoverySession
} from '../note-source/note-source-targets'
import { resolveWindowNoteOwner } from './window-note-owner'
import { createWindowNoteRequestHandlers } from './window-note-request-handlers'
import { installPairedApi } from './window-note-test-api'
import {
  ATTEMPT_ID,
  DESKTOP_TERM_TAB_ID,
  DISPLAY,
  GROUP_ID,
  HANDLE_2,
  INC_2,
  LEAF_1,
  LEAF_2,
  OWNER_KEY,
  PTY_2,
  WINDOW_KEY,
  WORKTREE_ID,
  makeNote,
  makeStatusEntry
} from './window-note-test-data'
import {
  disposePairedWorkspaceRoute,
  seedPairedWorkspace
} from './window-note-workspace.test-fixture'

vi.mock('@/diagnostics/telemetry/telemetry', () => ({ track: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

const initial = useAppStore.getState()

afterEach(() => {
  vi.useRealTimers()
  resetNoteTargetDiscoverySessionsForTests()
  resetNoteReservationClientForTests()
  disposePairedWorkspaceRoute()
  clearRuntimeCompatibilityCache()
  replaceRuntimeEnvironmentRevisions([])
  setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: false })
  useAppStore.setState(initial)
  vi.unstubAllGlobals()
})

async function discoverSplit(
  options: {
    permissionAtStatus?: number
    secondIncarnation?: () => string
    markdown?: boolean
    middleClosed?: boolean
  } = {}
) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const note = options.markdown
    ? makeNote({ source: 'markdown', filePath: 'docs/spec.md', selectedText: 'Retry policy' })
    : makeNote()
  seedPairedWorkspace({
    notes: [note],
    terminalCustomTitle: 'Review',
    agentStatuses: new Map([makeStatusEntry(DESKTOP_TERM_TAB_ID, LEAF_1, 'claude', 'done', '')]),
    runtimePaneTitlesByTabId: {
      [DESKTOP_TERM_TAB_ID]: options.middleClosed
        ? { 1: 'shell', 3: '✳ Claude Code' }
        : { 1: '✳ Claude Code', 2: '✳ Claude Code' }
    }
  })
  const api = installPairedApi({
    hostNotes: () => [note],
    permissionAtStatus: options.permissionAtStatus,
    secondIncarnation: options.secondIncarnation
  })
  const handlers = createWindowNoteRequestHandlers(() => true)
  const delivery = { attempt: ATTEMPT_ID, expiresAt: Date.now() + 10000, sameWindow: false }
  let id = 0
  const requests = {
    nextId: () => ++id,
    async listNoteTargets(request: Extract<WindowRequest, { op: 'listNoteTargets' }>) {
      const reply = await handlers.listNoteTargets({ ...delivery, request })
      return reply.status === 'targets'
        ? {
            ...reply,
            partial: false,
            items: reply.items.map((i) => ({ ...i, windowKey: WINDOW_KEY }))
          }
        : reply
    },
    async deliverNotes(request: Extract<WindowRequest, { op: 'deliverNotes' }>) {
      const reply = await handlers.deliverNotes({
        ...delivery,
        request,
        tabId: DESKTOP_TERM_TAB_ID,
        groupId: GROUP_ID
      })
      return { ...reply, windowKey: WINDOW_KEY }
    }
  }
  // Keep the refresh pending to observe the local lock established by the delivery receipt.
  const noteReservations = { query: () => new Promise(() => {}) }
  vi.stubGlobal('api', {
    ...window.api,
    ownership: { ...window.api.ownership, requests, noteReservations }
  })
  const owner = resolveWindowNoteOwner(useAppStore.getState(), DISPLAY, OWNER_KEY)
  if (!owner) {
    throw new Error('Missing paired owner')
  }
  const batch = captureNoteDeliveryBatch({
    owner,
    notes: [note],
    format: options.markdown ? 'markdown' : 'diff'
  })
  if (!batch) {
    throw new Error('Missing captured batch')
  }
  subscribeOwnerReservationBucket({
    owner,
    ownerKey: OWNER_KEY,
    token: Symbol(),
    getNotes: () => [note],
    onChange: () => {}
  })
  const ready = Promise.withResolvers<void>()
  const unsubscribe = subscribeNoteTargetDiscoverySession('split', () => {
    if (getNoteTargetDiscoverySnapshot('split').status !== 'loading') {
      ready.resolve()
    }
  })
  acquireNoteTargetDiscoverySession('split', { owner, ownerKey: OWNER_KEY, display: DISPLAY })
  await ready.promise
  unsubscribe()
  const snapshot = getNoteTargetDiscoverySnapshot('split')
  expect(snapshot.status).toBe('ready')
  const panes = snapshot.items.filter((item) => item.target.kind === 'terminal')
  expect(panes.map((item) => [item.name, item.subtitle])).toEqual([
    ['Review', 'Pane 1'],
    ['Review', 'Pane 2']
  ])
  const selected = panes[1]
  expect(isDesktopNoteTargetSelectable(snapshot, selected)).toBe(true)
  expect(findDesktopNoteTargetBySelectionKey('split', selected.rowPaneKey)).toBe(selected)
  expect(findDesktopNoteTargetBySelectionKey('split', selected.targetKey)).toBe(selected)
  expect(selected.target).toEqual({
    kind: 'terminal',
    leafId: LEAF_2,
    ptyId: PTY_2,
    handle: HANDLE_2,
    incarnationId: INC_2
  })
  const send = () =>
    deliverCapturedNoteBatch({ batch, targetItem: selected, getState: useAppStore.getState })
  return { api, send, batch, note, selected, status: () => getNoteDeliveryStatus(owner, note) }
}

it('discovers a title-only sibling and keeps its exact instance when the active tab changes', async () => {
  const { api, send, batch, note, status } = await discoverSplit()
  useAppStore.setState({ activeTabId: 'other-tab', activeWorktreeId: 'other-worktree' })
  const pending = send()
  await vi.advanceTimersByTimeAsync(1000)
  expect(await pending).toMatchObject({ kind: 'delivered', stage: 'submitted' })
  expect(status()).toEqual({ state: 'pending_cleanup', stage: 'submitted' })
  const cleanup = { deliveredDiffCommentSnapshots: [...batch.notes] }
  const edited = { ...note, updatedAt: 999, body: 'Edited' }
  const added = makeNote({ id: 'another' })
  expect(applyDiffCommentWrite([note, added], cleanup)).toEqual([added])
  expect(applyDiffCommentWrite([edited, added], cleanup)).toEqual([edited, added])
  const writes = api.calls.filter((call) => call.method === 'terminal.send')
  expect(writes.map((call) => call.params?.terminal)).toEqual([HANDLE_2, HANDLE_2])
  expect(writes.map((call) => call.params?.expectedIncarnationId)).toEqual([INC_2, INC_2])
  expect(api.terminalWrites).toEqual([
    '\u001b[200~File: src/app.ts\nLine: 12\nUser comment: "Check null branch"\u001b[201~',
    '\r'
  ])
  expect(useAppStore.getState().activeTabId).toBe('other-tab')
  expect(useAppStore.getState().terminalLayoutsByTabId[DESKTOP_TERM_TAB_ID]?.activeLeafId).toBe(
    LEAF_1
  )
})

it('sends only to live slot 3 after closing the middle pane leaves slots 1 and 3', async () => {
  // LEAF_2 is the second survivor, whose runtime slot remains 3.
  const { api, send } = await discoverSplit({ middleClosed: true })
  const pending = send()
  await vi.advanceTimersByTimeAsync(1000)
  expect(await pending).toMatchObject({ kind: 'delivered', stage: 'submitted' })
  const writes = api.calls.filter((call) => call.method === 'terminal.send')
  expect(writes.map((call) => [call.params?.terminal, call.params?.expectedIncarnationId])).toEqual(
    [
      [HANDLE_2, INC_2],
      [HANDLE_2, INC_2]
    ]
  )
  expect(api.terminalWrites).toEqual([
    '\u001b[200~File: src/app.ts\nLine: 12\nUser comment: "Check null branch"\u001b[201~',
    '\r'
  ])
})

it('sends the captured Markdown selection through the sidebar to the same second leaf', async () => {
  const { api, batch, selected, status } = await discoverSplit({ markdown: true })
  useAppStore.getState().openAgentSendPopoverTargetMode({
    id: 'pick',
    worktreeId: WORKTREE_ID,
    source: 'diff-notes',
    launchSource: 'notes_send',
    prompt: 'legacy prompt',
    label: 'Review',
    noteDelivery: {
      sessionId: 'split',
      owner: batch.owner,
      ownerKey: batch.ownerKey,
      display: DISPLAY,
      batch
    }
  })
  const pending = useAppStore.getState().sendPromptToSidebarAgentTarget(selected.targetKey)
  await vi.advanceTimersByTimeAsync(1000)
  expect(await pending).toBe(true)
  expect(status()).toEqual({ state: 'pending_cleanup', stage: 'submitted' })
  expect(api.terminalWrites).toEqual([expect.stringContaining('Retry policy'), '\r'])
  const writes = api.calls.filter((call) => call.method === 'terminal.send')
  expect(writes.map((call) => call.params?.terminal)).toEqual([HANDLE_2, HANDLE_2])
  expect(writes.map((call) => call.params?.expectedIncarnationId)).toEqual([INC_2, INC_2])
})

it('refuses a new incarnation under the same leaf, PTY and handle before writing', async () => {
  let incarnation = INC_2
  const { api, send } = await discoverSplit({ secondIncarnation: () => incarnation })
  incarnation = 'replacement'
  expect(await send()).toEqual({ kind: 'not_executed', reason: 'binding_changed' })
  expect(api.terminalWrites).toEqual([])
})

it('refuses approval before paste without writing', async () => {
  const { api, send } = await discoverSplit({ permissionAtStatus: 1 })
  expect(await send()).toEqual({ kind: 'not_executed', reason: 'forbidden' })
  expect(api.terminalWrites).toEqual([])
})

it('preserves an uncertain paste without Enter or retry when approval appears', async () => {
  const { api, send, status } = await discoverSplit({ permissionAtStatus: 2 })
  const pending = send()
  expect(await send()).toEqual({ kind: 'batch_invalid', reason: 'reserved_in_flight' })
  await vi.advanceTimersByTimeAsync(1000)
  expect(await pending).toEqual({ kind: 'unconfirmed', stage: 'pasted', reason: 'unconfirmed' })
  expect(status()).toEqual({ state: 'unconfirmed', stage: 'pasted' })
  expect(await send()).toEqual({ kind: 'batch_invalid', reason: 'reserved_unconfirmed' })
  expect(api.terminalWrites).toEqual([
    '\u001b[200~File: src/app.ts\nLine: 12\nUser comment: "Check null branch"\u001b[201~'
  ])
})
