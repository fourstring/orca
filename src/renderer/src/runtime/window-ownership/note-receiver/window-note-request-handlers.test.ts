// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentJournalRenderItem } from '../../../../../shared/agent-session/journal/agent-session-journal-types'
import { AGENT_SESSION_PERMISSION_MODES_RUNTIME_CAPABILITY } from '../../../../../shared/agent-session/options/permissions/agent-session-permission-modes-capability'
import {
  EMPTY_STRUCTURED_AGENT_SESSION,
  type StructuredAgentSessionState
} from '../../../../../shared/agent-session/view/live-read/structured-agent-session-reducer'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import type { RuntimeCapability } from '../../../../../shared/remote-runtime/protocol/protocol-version'
import { WRITE_ACCEPTED } from '../../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import { RELAY_TERMINAL_GUARD_CAPABILITY } from '../../../../../shared/terminal/runtime-policy/relay-terminal-guard'
import { TERMINAL_SEND_APPROVAL_GUARD_RUNTIME_CAPABILITY } from '../../../../../shared/terminal/runtime-policy/terminal-runtime-capabilities'
import {
  windowReplySchema,
  type WindowDelivery,
  type WindowReply,
  type WindowRequest
} from '../../../../../shared/window-ownership/window-request'
import {
  dropStructuredAgentSessionSends,
  resetStructuredAgentSessionSendsForTests,
  sendStructuredAgentSessionMessage
} from '@/components/native-chat/session/structured/delivery/structured-agent-session-message-sender'
import { noteStructuredAgentSessionFence } from '@/components/native-chat/session/structured/delivery/structured-agent-session-send-attempt'
import type { StructuredAgentSessionReadOwner } from '@/components/native-chat/session/structured/read/structured-agent-session-read-owner-contract'
import {
  adoptStructuredReadOwner,
  structuredReadOwnerKey
} from '@/components/native-chat/session/structured/read/structured-agent-session-read-owner-registry'
import {
  deleteStructuredAgentLaunchRecord,
  resetStructuredAgentLaunchPersistenceForTests,
  writeStructuredAgentLaunchRecord
} from '@/lib/agent-session/launch/structured-agent-session-launch-persistence'
import { setWindowOwnershipSnapshot } from '@/lib/workspace/ownership/window-ownership-client'
import { resetStructuredAgentSessionStatusFeedsForTests } from '@/runtime/native-chat/status/structured-agent-session-status-feed'
import { clearRuntimeCompatibilityCache } from '@/runtime/rpc/compatibility/runtime-compatibility-cache'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { useAppStore } from '@/store/index'
import { formatDeliveredNotesPrompt, toStrictNoteSnapshot } from '../note-source/note-source-batch'
import { createWindowNoteRequestHandlers } from './window-note-request-handlers'
import {
  ENV_ID,
  HOST_ID,
  RELAYED_ENV_ID,
  WORKTREE_ID,
  GROUP_ID,
  CHAT_TAB_ID,
  CHAT_SESSION_ID,
  DESKTOP_TERM_TAB_ID,
  GHOST_TERM_TAB_ID,
  LEAF_1,
  LEAF_2,
  LEAF_GHOST,
  HANDLE_1,
  HANDLE_2,
  PTY_1,
  PTY_2,
  RELAYED_PTY_1,
  INC_1,
  INC_2,
  ATTEMPT_ID,
  DISPLAY,
  OWNER_KEY,
  RELAYED_DISPLAY,
  RELAYED_OWNER_KEY,
  FULL_CAPABILITIES,
  makeNote,
  makeStatusEntry,
  makeChatStatusEntry
} from './window-note-test-data'
import { makeAcceptedSendReply, makeRefusalReply, installPairedApi } from './window-note-test-api'
import {
  seedPairedWorkspace,
  disposePairedWorkspaceRoute
} from './window-note-workspace.test-fixture'

const initialStoreState = useAppStore.getState()

function assertValidWindowReply(op: WindowRequest['op'], result: WindowReply['result']): void {
  expect(windowReplySchema.safeParse({ v: 1, attempt: ATTEMPT_ID, op, result }).success).toBe(true)
}

function makeTestReadOwner(state: StructuredAgentSessionState): StructuredAgentSessionReadOwner {
  const noop = (): void => {}
  const noopUnsub = () => noop
  return {
    trackSend: () => ({ issue: noop, settle: noop }),
    admit: async () => undefined,
    publishCreated: noop,
    retain: noopUnsub,
    activate: noopUnsub,
    dispose: noop,
    getSnapshot: () => ({
      state,
      loadingOlder: false,
      olderHistoryGeneration: 0,
      initialHistoryAutoLoad: false,
      current: true
    }),
    loadOlder: async () => 'exhausted',
    retainHistory: () => noop,
    trimHistory: noop,
    subscribe: noopUnsub,
    subscribeCommandsChanged: noopUnsub
  }
}

type DeliverDelivery = WindowDelivery & {
  request: Extract<WindowRequest, { op: 'deliverNotes' }>
}

const makeDeliverDelivery = (args: {
  tabId: string
  target: Extract<WindowRequest, { op: 'deliverNotes' }>['target']
  notes: readonly DiffComment[]
  format: 'diff' | 'markdown'
  fallbackExcerpts?: Record<string, string>
  sameWindow?: boolean
  display?: WindowRequest['display']
  ownerKey?: string
}): DeliverDelivery => ({
  attempt: ATTEMPT_ID,
  expiresAt: Date.now() + 10000,
  groupId: GROUP_ID,
  tabId: args.tabId,
  ...(args.sameWindow !== undefined ? { sameWindow: args.sameWindow } : {}),
  request: {
    v: 1,
    id: 2,
    budgetMs: 10000,
    display: args.display ?? DISPLAY,
    op: 'deliverNotes',
    target: args.target,
    ownerKey: args.ownerKey ?? OWNER_KEY,
    notes: args.notes.map(toStrictNoteSnapshot),
    format: args.format,
    ...(args.fallbackExcerpts ? { fallbackExcerpts: args.fallbackExcerpts } : {})
  }
})

function resetReceiverTestState(): void {
  resetStructuredAgentSessionSendsForTests()
  resetStructuredAgentSessionStatusFeedsForTests()
  resetStructuredAgentLaunchPersistenceForTests()
  clearRuntimeCompatibilityCache()
  replaceRuntimeEnvironmentRevisions([])
}

beforeEach(resetReceiverTestState)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  disposePairedWorkspaceRoute()
  resetReceiverTestState()
  setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: false })
  useAppStore.setState(initialStoreState)
})

describe('window-note-request-handlers', () => {
  it('lists live targets in one list RPC, drops ghosts, and gates by sameWindow', async () => {
    const note = makeNote()
    const secretPrompt = 'src/secret/auth.ts:42 leaked-diff-comment-body'
    let paneTitles: readonly [string | undefined, string | undefined] = [undefined, undefined]
    seedPairedWorkspace({
      notes: [note],
      includeGhostTerminal: true,
      chatLabel: '/Users/dev/secret-chat/auth.ts',
      terminalTitle: 'C:\\Users\\dev\\secret-term\\repo.ts',
      agentStatuses: new Map([
        makeChatStatusEntry(CHAT_SESSION_ID, 'claude', 'done', secretPrompt),
        makeStatusEntry(DESKTOP_TERM_TAB_ID, LEAF_1, 'codex', 'done', secretPrompt),
        makeStatusEntry(DESKTOP_TERM_TAB_ID, LEAF_2, 'claude', 'done', secretPrompt),
        makeStatusEntry(GHOST_TERM_TAB_ID, LEAF_GHOST, 'codex', 'done', 'Exited ghost')
      ])
    })
    const api = installPairedApi({ hostNotes: () => [note], terminalPaneTitles: () => paneTitles })
    const handlers = createWindowNoteRequestHandlers(() => true)

    const listDelivery: WindowDelivery & {
      request: Extract<WindowRequest, { op: 'listNoteTargets' }>
    } = {
      attempt: ATTEMPT_ID,
      expiresAt: Date.now() + 5000,
      sameWindow: false,
      request: { v: 1, id: 1, budgetMs: 2500, display: DISPLAY, op: 'listNoteTargets' }
    }
    const result = await handlers.listNoteTargets(listDelivery)
    assertValidWindowReply('listNoteTargets', result)
    if (result.status !== 'targets') {
      throw new Error(`Expected targets, got ${result.status}`)
    }
    expect(api.calls.filter((c) => c.method === 'terminal.list')).toHaveLength(1)
    expect(result.items).toHaveLength(3)
    expect(result.items.map((i) => i.tabId)).toEqual([
      CHAT_TAB_ID,
      DESKTOP_TERM_TAB_ID,
      DESKTOP_TERM_TAB_ID
    ])
    expect(result.items[1].target).toEqual({
      kind: 'terminal',
      leafId: LEAF_1,
      ptyId: PTY_1,
      handle: HANDLE_1,
      incarnationId: INC_1
    })
    expect(result.items.every((item) => !item.disabledReason)).toBe(true)
    expect(result.items.map((i) => i.name)).toEqual(['Claude', 'Codex', 'Claude'])
    expect(result.items.every((i) => i.subtitle === undefined)).toBe(true)
    const initialShown = result.items.map((i) => `${i.name}\n${i.subtitle ?? ''}`).join('\n')
    for (const forbidden of [
      'src/secret',
      'leaked-diff-comment-body',
      'secret-chat',
      'secret-term',
      LEAF_1,
      LEAF_2,
      PTY_1,
      PTY_2,
      HANDLE_1,
      HANDLE_2,
      INC_1,
      INC_2,
      CHAT_SESSION_ID
    ]) {
      expect(initialShown).not.toContain(forbidden)
    }

    // Legacy host without incarnation-guard disables terminals unless Main marks sameWindow === true.
    seedPairedWorkspace({
      notes: [note],
      capabilities: [
        TERMINAL_SEND_APPROVAL_GUARD_RUNTIME_CAPABILITY,
        AGENT_SESSION_PERMISSION_MODES_RUNTIME_CAPABILITY
      ]
    })
    const crossResult = await handlers.listNoteTargets({ ...listDelivery, sameWindow: undefined })
    assertValidWindowReply('listNoteTargets', crossResult)
    expect(crossResult.status).toBe('targets')
    const crossItems = crossResult.status === 'targets' ? crossResult.items : []
    const crossChat = crossItems.find((i) => i.target.kind === 'agent-session')
    expect(crossChat?.disabledReason).toBeUndefined()
    const crossTerms = crossItems.filter((i) => i.target.kind === 'terminal')
    expect(crossTerms).toHaveLength(2)
    expect(crossTerms.every((i) => i.disabledReason?.includes('Update Orca'))).toBe(true)

    const sameWindowResult = await handlers.listNoteTargets({ ...listDelivery, sameWindow: true })
    assertValidWindowReply('listNoteTargets', sameWindowResult)
    expect(sameWindowResult.status).toBe('targets')
    const sameItems = sameWindowResult.status === 'targets' ? sameWindowResult.items : []
    expect(sameItems.every((i) => !i.disabledReason)).toBe(true)

    // Safe user custom titles stay visible while prompt/path/OSC titles never leak and sibling leaves stay distinct.
    paneTitles = ['/Users/dev/secret-pane/a.ts', 'src/secret/b.ts:9']
    seedPairedWorkspace({
      notes: [note],
      chatLabel: '/Users/dev/secret-chat/auth.ts',
      chatCustomLabel: 'Release Chat',
      terminalTitle: 'Auto OSC Title',
      terminalCustomTitle: 'Shared Dev Tab',
      runtimePaneTitlesByTabId: {
        [DESKTOP_TERM_TAB_ID]: { 1: '/Users/dev/secret-a', 2: 'C:\\secret\\b' }
      },
      agentStatuses: new Map([
        makeChatStatusEntry(CHAT_SESSION_ID, 'claude', 'done', secretPrompt),
        makeStatusEntry(DESKTOP_TERM_TAB_ID, LEAF_1, 'codex', 'done', secretPrompt),
        makeStatusEntry(DESKTOP_TERM_TAB_ID, LEAF_2, 'codex', 'done', secretPrompt)
      ])
    })
    const dupResult = await handlers.listNoteTargets(listDelivery)
    assertValidWindowReply('listNoteTargets', dupResult)
    const dupItems = dupResult.status === 'targets' ? dupResult.items : []
    const dupChat = dupItems.find((i) => i.target.kind === 'agent-session')
    expect(dupChat?.name).toBe('Release Chat')
    expect(dupChat?.subtitle).toBeUndefined()
    const dupTerms = dupItems.filter((i) => i.target.kind === 'terminal')
    expect(dupTerms.map((i) => i.name)).toEqual(['Shared Dev Tab', 'Shared Dev Tab'])
    expect(dupTerms.map((i) => i.subtitle)).toEqual(['Pane 1', 'Pane 2'])
    expect(dupTerms.map((i) => i.target)).toEqual([
      { kind: 'terminal', leafId: LEAF_1, ptyId: PTY_1, handle: HANDLE_1, incarnationId: INC_1 },
      { kind: 'terminal', leafId: LEAF_2, ptyId: PTY_2, handle: HANDLE_2, incarnationId: INC_2 }
    ])
    const dupShown = dupItems.map((i) => `${i.name}\n${i.subtitle ?? ''}`).join('\n')
    for (const forbidden of [
      'src/secret',
      'leaked-diff-comment-body',
      'secret-chat',
      'secret-pane',
      'secret-a',
      'Auto OSC Title'
    ]) {
      expect(dupShown).not.toContain(forbidden)
    }

    paneTitles = ['Auto OSC Title', 'Auto OSC Title']
    const oscCopyResult = await handlers.listNoteTargets(listDelivery)
    assertValidWindowReply('listNoteTargets', oscCopyResult)
    const oscCopyTerms =
      oscCopyResult.status === 'targets'
        ? oscCopyResult.items.filter((i) => i.target.kind === 'terminal')
        : []
    expect(oscCopyTerms.map((i) => i.subtitle)).toEqual(['Pane 1', 'Pane 2'])

    paneTitles = ['API Worker', 'UI Worker']
    const namedResult = await handlers.listNoteTargets(listDelivery)
    assertValidWindowReply('listNoteTargets', namedResult)
    const namedTerms =
      namedResult.status === 'targets'
        ? namedResult.items.filter((i) => i.target.kind === 'terminal')
        : []
    expect(namedTerms.map((i) => i.subtitle)).toEqual(['API Worker', 'UI Worker'])

    // Non-ASCII relative paths (with spaces and / or \) as custom titles fall back safely; normal Chinese names stay visible.
    const cnStatuses = new Map([
      makeChatStatusEntry(CHAT_SESSION_ID, 'claude', 'done', secretPrompt),
      makeStatusEntry(DESKTOP_TERM_TAB_ID, LEAF_1, 'codex', 'done', secretPrompt),
      makeStatusEntry(DESKTOP_TERM_TAB_ID, LEAF_2, 'codex', 'done', secretPrompt)
    ])
    paneTitles = ['文档/评审.md', '我的 目录\\评审 笔记.md']
    seedPairedWorkspace({
      notes: [note],
      chatCustomLabel: 'src/登录.ts',
      terminalCustomTitle: '我的 文档/评审.md',
      agentStatuses: cnStatuses
    })
    const cnPathResult = await handlers.listNoteTargets(listDelivery)
    assertValidWindowReply('listNoteTargets', cnPathResult)
    const cnPathItems = cnPathResult.status === 'targets' ? cnPathResult.items : []
    const cnPathChat = cnPathItems.find((i) => i.target.kind === 'agent-session')
    expect(cnPathChat?.name).toBe('Claude')
    expect(cnPathChat?.subtitle).toBeUndefined()
    expect(cnPathChat?.target).toEqual({ kind: 'agent-session', entityId: CHAT_SESSION_ID })
    const cnPathTerms = cnPathItems.filter((i) => i.target.kind === 'terminal')
    expect(cnPathTerms.map((i) => i.name)).toEqual(['Codex', 'Codex'])
    expect(cnPathTerms.map((i) => i.subtitle)).toEqual(['Pane 1', 'Pane 2'])
    expect(cnPathTerms.map((i) => i.target)).toEqual([
      { kind: 'terminal', leafId: LEAF_1, ptyId: PTY_1, handle: HANDLE_1, incarnationId: INC_1 },
      { kind: 'terminal', leafId: LEAF_2, ptyId: PTY_2, handle: HANDLE_2, incarnationId: INC_2 }
    ])
    const cnPathShown = cnPathItems.map((i) => `${i.name}\n${i.subtitle ?? ''}`).join('\n')
    for (const forbidden of [
      'src/登录.ts',
      '登录.ts',
      '我的 文档/评审.md',
      '文档/评审.md',
      '我的 目录',
      '评审 笔记'
    ]) {
      expect(cnPathShown).not.toContain(forbidden)
    }

    paneTitles = ['前端 / 后端', '接口联调']
    seedPairedWorkspace({
      notes: [note],
      chatCustomLabel: '发布评审',
      terminalCustomTitle: '共享开发终端',
      agentStatuses: cnStatuses
    })
    const cnSafeResult = await handlers.listNoteTargets(listDelivery)
    assertValidWindowReply('listNoteTargets', cnSafeResult)
    const cnSafeItems = cnSafeResult.status === 'targets' ? cnSafeResult.items : []
    expect(cnSafeItems.find((i) => i.target.kind === 'agent-session')?.name).toBe('发布评审')
    const cnSafeTerms = cnSafeItems.filter((i) => i.target.kind === 'terminal')
    expect(cnSafeTerms.map((i) => i.name)).toEqual(['共享开发终端', '共享开发终端'])
    expect(cnSafeTerms.map((i) => i.subtitle)).toEqual(['前端 / 后端', '接口联调'])
  })

  it('delivers Chat notes with post-FIFO version check, no relaunch, and unknown', async () => {
    const markdownNote = makeNote({
      id: 'md-1',
      filePath: 'docs/spec.md',
      lineNumber: 0,
      source: 'markdown',
      body: 'Clarify retry semantics'
    })
    let currentHostNotes: DiffComment[] = [markdownNote]
    seedPairedWorkspace({ notes: [markdownNote] })
    noteStructuredAgentSessionFence(CHAT_SESSION_ID, 4)
    const firstPending = Promise.withResolvers<void>()
    let holdFirstSend = false
    let dropAfterSend = false
    let nextSendReply: (() => unknown) | null = null
    const api = installPairedApi({
      hostNotes: () => currentHostNotes,
      onAgentSessionSend: async (clientMessageId, sequence) => {
        if (holdFirstSend) {
          holdFirstSend = false
          await firstPending.promise
        }
        if (dropAfterSend) {
          dropAfterSend = false
          queueMicrotask(() => dropStructuredAgentSessionSends(CHAT_SESSION_ID))
          return await new Promise(() => {})
        }
        if (nextSendReply) {
          const reply = nextSendReply
          nextSendReply = null
          return reply()
        }
        return makeAcceptedSendReply(clientMessageId, DISPLAY.server.runtimeId, sequence)
      }
    })
    const handlers = createWindowNoteRequestHandlers(() => true)
    const fallbackExcerpts = { 'md-1': '## Retry policy\nDo not auto-resend.' }
    const makeChatDelivery = (note: DiffComment): DeliverDelivery =>
      makeDeliverDelivery({
        tabId: CHAT_TAB_ID,
        target: { kind: 'agent-session', entityId: CHAT_SESSION_ID },
        notes: [note],
        format: 'markdown',
        fallbackExcerpts,
        sameWindow: false
      })

    const okReply = await handlers.deliverNotes(makeChatDelivery(markdownNote))
    assertValidWindowReply('deliverNotes', okReply)
    expect(okReply).toEqual({ status: 'completed', stage: 'recorded', tabId: CHAT_TAB_ID })
    const expectedPrompt = formatDeliveredNotesPrompt({
      notes: [toStrictNoteSnapshot(markdownNote)],
      format: 'markdown',
      fallbackExcerpts
    })
    expect(api.chatSends[0]).toMatchObject({ sessionId: CHAT_SESSION_ID, text: expectedPrompt })
    expect(useAppStore.getState().worktreesByRepo['repo-1']?.[0]?.diffComments).toHaveLength(1)

    // Post-FIFO dequeue check: host note edited to V2 while prior send hangs -> zero send for V1.
    holdFirstSend = true
    const prior = sendStructuredAgentSessionMessage({
      sessionId: CHAT_SESSION_ID,
      target: { kind: 'environment', environmentId: ENV_ID },
      text: 'prior chat message'
    })
    expect(prior).not.toBeNull()
    const queuedDelivery = handlers.deliverNotes(makeChatDelivery(markdownNote))
    currentHostNotes = [{ ...markdownNote, body: 'Edited V2 body', updatedAt: 999 }]
    firstPending.resolve()
    expect(await prior?.outcome).toBe('recorded')
    expect(api.chatSends[1]?.clientMessageId).toBe(prior?.clientMessageId)
    const staleReply = await queuedDelivery
    assertValidWindowReply('deliverNotes', staleReply)
    expect(staleReply).toEqual({ status: 'notExecuted', reason: 'binding_changed' })
    expect(api.chatSends.filter((s) => s.text === expectedPrompt)).toHaveLength(1)

    // Failed launch session is refused with zero relaunch.
    currentHostNotes = [markdownNote]
    writeStructuredAgentLaunchRecord({
      surfaceAddress: { worktreeId: WORKTREE_ID, targetGroupId: GROUP_ID, precedingTabIds: [] },
      sessionId: CHAT_SESSION_ID,
      agent: 'claude',
      executionHostId: HOST_ID,
      lifecycle: 'failed',
      clientOperationId: 'op-failed-1',
      payloadFingerprint: 'fp-failed-1',
      expectedRuntimeFence: 4,
      failedAt: 1
    })
    const failedLaunchReply = await handlers.deliverNotes(makeChatDelivery(markdownNote))
    assertValidWindowReply('deliverNotes', failedLaunchReply)
    expect(failedLaunchReply).toEqual({ status: 'notExecuted', reason: 'window_unavailable' })
    expect(api.chatSends.filter((s) => s.text === expectedPrompt)).toHaveLength(1)
    deleteStructuredAgentLaunchRecord(CHAT_SESSION_ID)

    // Mounted blocking approval prompt refuses with forbidden and zero outbound send.
    const readKey = structuredReadOwnerKey(CHAT_SESSION_ID, {
      kind: 'environment',
      environmentId: ENV_ID
    })
    const approvalItem: AgentJournalRenderItem = {
      itemId: 'approval-1',
      revision: 1,
      sequence: 1,
      observedAt: 1,
      body: {
        kind: 'approval',
        title: 'Run shell',
        detail: null,
        options: [],
        resolution: { state: 'pending', selectedOptionId: null, resolvedBy: null, resolvedAt: null }
      }
    }
    adoptStructuredReadOwner(
      readKey,
      makeTestReadOwner({ ...EMPTY_STRUCTURED_AGENT_SESSION, items: [approvalItem] })
    )
    const approvalReply = await handlers.deliverNotes(makeChatDelivery(markdownNote))
    assertValidWindowReply('deliverNotes', approvalReply)
    expect(approvalReply).toEqual({ status: 'notExecuted', reason: 'forbidden' })
    expect(api.chatSends).toHaveLength(2)
    resetStructuredAgentSessionSendsForTests()
    noteStructuredAgentSessionFence(CHAT_SESSION_ID, 4)

    // Real AgentSessionWriteFailure mapping: definite refusals map precisely; unknown never becomes zero-write.
    nextSendReply = () =>
      makeRefusalReply('agent_session_operation_invalid', DISPLAY.server.runtimeId, {
        reason: 'promptPending'
      })
    const promptPendingReply = await handlers.deliverNotes(makeChatDelivery(markdownNote))
    assertValidWindowReply('deliverNotes', promptPendingReply)
    expect(promptPendingReply).toEqual({ status: 'notExecuted', reason: 'forbidden' })

    nextSendReply = () =>
      makeRefusalReply('structured_agent_session_unsupported', DISPLAY.server.runtimeId, {
        reason: 'hostUnsupported'
      })
    const unsupportedReply = await handlers.deliverNotes(makeChatDelivery(markdownNote))
    assertValidWindowReply('deliverNotes', unsupportedReply)
    expect(unsupportedReply).toEqual({ status: 'notExecuted', reason: 'unsupported' })

    nextSendReply = () =>
      makeRefusalReply('agent_session_operation_unknown', DISPLAY.server.runtimeId, {
        reason: 'outcomeUnknown'
      })
    const unknownRefusalReply = await handlers.deliverNotes(makeChatDelivery(markdownNote))
    assertValidWindowReply('deliverNotes', unknownRefusalReply)
    expect(unknownRefusalReply).toEqual({
      status: 'unknown',
      stage: 'submitted',
      reason: 'unconfirmed'
    })
    resetStructuredAgentSessionSendsForTests()
    noteStructuredAgentSessionFence(CHAT_SESSION_ID, 4)

    nextSendReply = () => makeAcceptedSendReply('another-message-id', DISPLAY.server.runtimeId)
    const mismatchedReply = await handlers.deliverNotes(makeChatDelivery(markdownNote))
    assertValidWindowReply('deliverNotes', mismatchedReply)
    expect(mismatchedReply).toEqual({
      status: 'unknown',
      stage: 'submitted',
      reason: 'unconfirmed'
    })
    resetStructuredAgentSessionSendsForTests()
    noteStructuredAgentSessionFence(CHAT_SESSION_ID, 4)

    // Drop after outbound issue must report unknown/submitted (never notExecuted).
    dropAfterSend = true
    const lostReply = await handlers.deliverNotes(makeChatDelivery(markdownNote))
    assertValidWindowReply('deliverNotes', lostReply)
    expect(lostReply).toEqual({ status: 'unknown', stage: 'submitted', reason: 'lost' })
  })

  it('delivers background Terminal notes, blocks pre-write, keeps post-paste unknown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const note = makeNote()
    let currentHostNotes: DiffComment[] = [note]
    let currentRuntimeId: string = DISPLAY.server.runtimeId
    let currentCapabilities: readonly RuntimeCapability[] = FULL_CAPABILITIES
    let dropShareOnStatus = false
    let swapRuntimeOnPaste = false
    seedPairedWorkspace({ notes: [note], backgroundActive: true })
    const api = installPairedApi({
      hostNotes: () => currentHostNotes,
      capabilities: () => currentCapabilities,
      runtimeId: () => currentRuntimeId,
      onAgentStatus: () => {
        if (dropShareOnStatus) {
          dropShareOnStatus = false
          setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })
        }
      },
      onTerminalSend: (params) => {
        if (swapRuntimeOnPaste && typeof params.text === 'string') {
          swapRuntimeOnPaste = false
          currentRuntimeId = 'rt-2'
        }
        return { accepted: true, writeSettlement: WRITE_ACCEPTED }
      }
    })
    const handlers = createWindowNoteRequestHandlers(() => true)
    const makeTermDelivery = (sameWindow?: boolean): DeliverDelivery =>
      makeDeliverDelivery({
        tabId: DESKTOP_TERM_TAB_ID,
        target: {
          kind: 'terminal',
          leafId: LEAF_1,
          ptyId: PTY_1,
          handle: HANDLE_1,
          incarnationId: INC_1
        },
        notes: [note],
        format: 'diff',
        sameWindow
      })

    // Background tab & inactive leaf delivers without switching focus or tabs.
    const okPending = handlers.deliverNotes(makeTermDelivery(false))
    await vi.advanceTimersByTimeAsync(1000)
    const okReply = await okPending
    assertValidWindowReply('deliverNotes', okReply)
    const expectedSubmitted = {
      status: 'completed',
      stage: 'submitted',
      tabId: DESKTOP_TERM_TAB_ID
    }
    expect(okReply).toEqual(expectedSubmitted)
    const expectedPaste =
      '\u001b[200~File: src/app.ts\nLine: 12\nUser comment: "Check null branch"\u001b[201~'
    expect(api.terminalWrites).toEqual([expectedPaste, '\r'])
    expect(useAppStore.getState().activeWorktreeId).toBe('other-worktree')
    expect(useAppStore.getState().activeTabId).toBe('other-tab')

    // Authoritative host note edited -> zero terminal RPCs or writes.
    api.calls.length = 0
    api.terminalWrites.length = 0
    currentHostNotes = [{ ...note, body: 'Edited on host', updatedAt: 999 }]
    const staleReply = await handlers.deliverNotes(makeTermDelivery(false))
    assertValidWindowReply('deliverNotes', staleReply)
    expect(staleReply).toEqual({ status: 'notExecuted', reason: 'binding_changed' })
    expect(api.calls.filter((c) => c.method.startsWith('terminal.'))).toHaveLength(0)
    expect(api.terminalWrites).toHaveLength(0)

    // Share lost during terminal.agentStatus blocks paste with zero writes.
    currentHostNotes = [note]
    dropShareOnStatus = true
    const movedReply = await handlers.deliverNotes(makeTermDelivery(false))
    assertValidWindowReply('deliverNotes', movedReply)
    expect(movedReply).toEqual({ status: 'notExecuted', reason: 'no_share' })
    expect(api.terminalWrites).toHaveLength(0)

    // Mid-turn hook-silent approval refusal (working amp) blocks before any RPC or write.
    seedPairedWorkspace({
      notes: [note],
      backgroundActive: true,
      agentStatuses: new Map([
        makeStatusEntry(DESKTOP_TERM_TAB_ID, LEAF_1, 'amp', 'working', 'Running tool')
      ])
    })
    api.calls.length = 0
    api.terminalWrites.length = 0
    const approvalReply = await handlers.deliverNotes(makeTermDelivery(false))
    assertValidWindowReply('deliverNotes', approvalReply)
    expect(approvalReply).toEqual({ status: 'notExecuted', reason: 'forbidden' })
    expect(api.calls).toHaveLength(0)
    expect(api.terminalWrites).toHaveLength(0)

    // Legacy paired host without incarnation-guard refuses omitted/cross-window sameWindow,
    // and preserves sameWindow === true.
    currentCapabilities = [TERMINAL_SEND_APPROVAL_GUARD_RUNTIME_CAPABILITY]
    clearRuntimeCompatibilityCache()
    seedPairedWorkspace({
      notes: [note],
      backgroundActive: true,
      capabilities: currentCapabilities
    })
    api.calls.length = 0
    const legacyCross = await handlers.deliverNotes(makeTermDelivery(undefined))
    assertValidWindowReply('deliverNotes', legacyCross)
    expect(legacyCross).toEqual({ status: 'notExecuted', reason: 'unsupported' })
    expect(api.calls).toHaveLength(0)
    expect(api.terminalWrites).toHaveLength(0)

    const legacySamePending = handlers.deliverNotes(makeTermDelivery(true))
    await vi.advanceTimersByTimeAsync(1000)
    const legacySame = await legacySamePending
    assertValidWindowReply('deliverNotes', legacySame)
    expect(legacySame).toEqual(expectedSubmitted)

    // Post-paste runtime swap must return unknown (stage: 'pasted') with zero retry.
    currentCapabilities = FULL_CAPABILITIES
    clearRuntimeCompatibilityCache()
    seedPairedWorkspace({ notes: [note], backgroundActive: true })
    api.terminalWrites.length = 0
    swapRuntimeOnPaste = true
    const postPastePending = handlers.deliverNotes(makeTermDelivery(false))
    await vi.advanceTimersByTimeAsync(1000)
    const postPasteReply = await postPastePending
    assertValidWindowReply('deliverNotes', postPasteReply)
    expect(postPasteReply).toEqual({ status: 'unknown', stage: 'pasted', reason: 'unconfirmed' })
    expect(api.terminalWrites).toEqual([expectedPaste])

    // Relayed WSL checks verified, non-retired, same-revision parent relay guard even when child has snapshot.
    currentRuntimeId = DISPLAY.server.runtimeId
    clearRuntimeCompatibilityCache()
    const relayedListDelivery: WindowDelivery & {
      request: Extract<WindowRequest, { op: 'listNoteTargets' }>
    } = {
      attempt: ATTEMPT_ID,
      expiresAt: Date.now() + 5000,
      sameWindow: false,
      request: { v: 1, id: 3, budgetMs: 2500, display: RELAYED_DISPLAY, op: 'listNoteTargets' }
    }
    const makeRelayedDelivery = (sameWindow?: boolean): DeliverDelivery =>
      makeDeliverDelivery({
        tabId: DESKTOP_TERM_TAB_ID,
        target: {
          kind: 'terminal',
          leafId: LEAF_1,
          ptyId: RELAYED_PTY_1,
          handle: HANDLE_1,
          incarnationId: INC_1
        },
        notes: [note],
        format: 'diff',
        sameWindow,
        display: RELAYED_DISPLAY,
        ownerKey: RELAYED_OWNER_KEY
      })
    seedPairedWorkspace({
      notes: [note],
      environmentId: RELAYED_ENV_ID,
      capabilities: FULL_CAPABILITIES,
      parentCapabilities: []
    })
    api.calls.length = 0
    api.terminalWrites.length = 0
    const relayedNoCapList = await handlers.listNoteTargets(relayedListDelivery)
    assertValidWindowReply('listNoteTargets', relayedNoCapList)
    const relayedNoCapTerms =
      relayedNoCapList.status === 'targets'
        ? relayedNoCapList.items.filter((i) => i.target.kind === 'terminal')
        : []
    expect(relayedNoCapTerms).toHaveLength(2)
    expect(relayedNoCapTerms.every((i) => i.disabledReason?.includes('Update Orca'))).toBe(true)
    api.calls.length = 0
    const relayedCrossRefusal = await handlers.deliverNotes(makeRelayedDelivery(false))
    assertValidWindowReply('deliverNotes', relayedCrossRefusal)
    expect(relayedCrossRefusal).toEqual({ status: 'notExecuted', reason: 'unsupported' })
    expect(api.calls.filter((c) => c.method.startsWith('terminal.'))).toHaveLength(0)
    expect(api.terminalWrites).toHaveLength(0)

    const relayedSamePending = handlers.deliverNotes(makeRelayedDelivery(true))
    await vi.advanceTimersByTimeAsync(1000)
    expect(await relayedSamePending).toEqual(expectedSubmitted)

    // Parent with verified RELAY_TERMINAL_GUARD_CAPABILITY at matching revision enables cross-window delivery.
    seedPairedWorkspace({
      notes: [note],
      environmentId: RELAYED_ENV_ID,
      capabilities: FULL_CAPABILITIES,
      parentCapabilities: [RELAY_TERMINAL_GUARD_CAPABILITY]
    })
    api.terminalWrites.length = 0
    const relayedOkList = await handlers.listNoteTargets(relayedListDelivery)
    assertValidWindowReply('listNoteTargets', relayedOkList)
    const relayedOkTerms =
      relayedOkList.status === 'targets'
        ? relayedOkList.items.filter((i) => i.target.kind === 'terminal')
        : []
    expect(relayedOkTerms.every((i) => !i.disabledReason)).toBe(true)
    const relayedOkPending = handlers.deliverNotes(makeRelayedDelivery(false))
    await vi.advanceTimersByTimeAsync(1000)
    expect(await relayedOkPending).toEqual(expectedSubmitted)

    // Mismatched parent pairingRevision or retired parent blocks cross-window despite child verified snapshot.
    seedPairedWorkspace({
      notes: [note],
      environmentId: RELAYED_ENV_ID,
      capabilities: FULL_CAPABILITIES,
      parentCapabilities: [RELAY_TERMINAL_GUARD_CAPABILITY],
      parentPairingRevision: 4
    })
    expect(await handlers.deliverNotes(makeRelayedDelivery(false))).toEqual({
      status: 'notExecuted',
      reason: 'unsupported'
    })
    seedPairedWorkspace({
      notes: [note],
      environmentId: RELAYED_ENV_ID,
      capabilities: FULL_CAPABILITIES,
      parentCapabilities: [RELAY_TERMINAL_GUARD_CAPABILITY],
      parentRetired: true
    })
    expect(await handlers.deliverNotes(makeRelayedDelivery(false))).toEqual({
      status: 'notExecuted',
      reason: 'window_unavailable'
    })
  })
})
