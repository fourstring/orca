// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentJournalSubmission } from '../../../../../../../shared/agent-session/journal/agent-session-journal-types'
import { STRUCTURED_AGENT_SESSION_SUBMISSION_MISSING } from '../../../../../../../shared/agent-session/requests/structured-agent-session-send-evidence'
import {
  MIN_COMPATIBLE_RUNTIME_SERVER_VERSION,
  RUNTIME_PROTOCOL_VERSION
} from '../../../../../../../shared/remote-runtime/protocol/protocol-version'
import { clearRuntimeCompatibilityCache } from '@/runtime/rpc/compatibility/runtime-compatibility-cache'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { installSharedBotHostCatalog } from '@/runtime/hosts/shared-bot-hosts/shared-bot-host-catalog'
import {
  readNativeChatComposerDraft,
  updateNativeChatComposerDraft
} from '../../../drafts/native-chat-composer-draft-store'
import { clearNativeChatComposerDraftsForTests } from '../../../drafts/native-chat-draft-reset'
import { structuredAgentSessionDraftScopeKey } from '../../../drafts/native-chat-draft-scope'
import {
  dropStructuredAgentSessionSends,
  resetStructuredAgentSessionSendsForTests,
  sendGuardedStructuredAgentSessionMessage,
  sendStructuredAgentSessionMessage,
  settleStructuredAgentSessionSendsFromJournal
} from './structured-agent-session-message-sender'
import {
  getStructuredAgentSessionPendingSends,
  getStructuredAgentSessionSendNotice,
  holdStructuredAgentSessionSends
} from './structured-agent-session-pending-sends'
import {
  forgetStructuredAgentSessionFence,
  noteStructuredAgentSessionFence
} from './structured-agent-session-send-attempt'
import { runtimes } from './structured-agent-session-send-runtime'

const SESSION = 'guarded-session-1'
const LOCAL = { kind: 'local' } as const
const PAIRED_ENV = 'env-paired-1'
const PAIRED = { kind: 'environment', environmentId: PAIRED_ENV } as const
const DRAFT_TEXT = 'user typed draft in target chat'

type TransportCall = {
  method: string
  params: unknown
  selector?: string
  expectedEnvironmentRuntimeId?: string
  expectedEnvironmentPairingRevision?: number
  resolve: (response: unknown) => void
  reject: (error: unknown) => void
}

function makeSubmission(
  clientMessageId: string,
  dispatchState: AgentJournalSubmission['dispatchState'],
  extra: Partial<AgentJournalSubmission> = {}
): AgentJournalSubmission {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the fields settlement reads.
  return { clientMessageId, dispatchState, submittedAt: 1, ...extra } as AgentJournalSubmission
}

function okSendEnvelope(clientMessageId: string, submissionId = clientMessageId) {
  return {
    id: 'agentSession.send',
    ok: true,
    result: {
      ok: true,
      replayed: false,
      fence: 4,
      cursor: { epoch: 'e', sequence: 2 },
      value: {
        clientMessageId: submissionId,
        submission: makeSubmission(submissionId, 'accepted')
      }
    }
  }
}

function statusEnvelope(runtimeId: string) {
  return {
    id: 'status.get',
    ok: true,
    result: {
      runtimeId,
      runtimeProtocolVersion: RUNTIME_PROTOCOL_VERSION,
      minCompatibleRuntimeClientVersion: MIN_COMPATIBLE_RUNTIME_SERVER_VERSION,
      capabilities: []
    }
  }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await Promise.resolve()
  }
}

function sendTextOf(params: unknown): string | undefined {
  if (typeof params !== 'object' || params === null || !('body' in params)) {
    return undefined
  }
  const body = params.body
  if (
    typeof body !== 'object' ||
    body === null ||
    !('blocks' in body) ||
    !Array.isArray(body.blocks)
  ) {
    return undefined
  }
  const first = body.blocks[0]
  return typeof first === 'object' &&
    first !== null &&
    first.type === 'text' &&
    typeof first.text === 'string'
    ? first.text
    : undefined
}

function installTransportStub() {
  const localCalls: TransportCall[] = []
  const envCalls: TransportCall[] = []
  const envSubscribes: {
    method: string
    expectedEnvironmentRuntimeId?: string
    expectedEnvironmentPairingRevision?: number
    onResponse: (response: unknown) => void
    onError: (error: { message: string }) => void
    unsubscribed: boolean
  }[] = []

  const runtime = {
    call: vi.fn(
      (req: { method: string; params: unknown }) =>
        new Promise((resolve, reject) => {
          localCalls.push({ method: req.method, params: req.params, resolve, reject })
        })
    )
  }
  const runtimeEnvironments = {
    call: vi.fn(
      (req: {
        selector: string
        method: string
        params?: unknown
        expectedEnvironmentRuntimeId?: string
        expectedEnvironmentPairingRevision?: number
      }) =>
        new Promise((resolve, reject) => {
          envCalls.push({
            selector: req.selector,
            method: req.method,
            params: req.params,
            expectedEnvironmentRuntimeId: req.expectedEnvironmentRuntimeId,
            expectedEnvironmentPairingRevision: req.expectedEnvironmentPairingRevision,
            resolve,
            reject
          })
        })
    ),
    subscribe: vi.fn(
      async (
        req: {
          method: string
          expectedEnvironmentRuntimeId?: string
          expectedEnvironmentPairingRevision?: number
        },
        callbacks: {
          onResponse: (response: unknown) => void
          onError: (error: { message: string }) => void
        }
      ) => {
        const entry = {
          method: req.method,
          expectedEnvironmentRuntimeId: req.expectedEnvironmentRuntimeId,
          expectedEnvironmentPairingRevision: req.expectedEnvironmentPairingRevision,
          onResponse: callbacks.onResponse,
          onError: callbacks.onError,
          unsubscribed: false
        }
        envSubscribes.push(entry)
        return {
          unsubscribe: () => {
            entry.unsubscribed = true
          }
        }
      }
    ),
    cancelSubscription: vi.fn(async () => undefined)
  }

  Object.assign(window, {
    api: {
      runtime,
      runtimeEnvironments,
      sharedBotHosts: {
        list: async () => ({ hosts: [], sharing: false }),
        onChanged: () => () => {}
      }
    }
  })

  return { localCalls, envCalls, envSubscribes }
}

describe('guarded structured agent session message sender (real RPC & draft chain)', () => {
  let transport: ReturnType<typeof installTransportStub>
  const draftScope = structuredAgentSessionDraftScopeKey(SESSION)

  const expectDraftIntact = () => {
    expect(readNativeChatComposerDraft(draftScope).text).toBe(DRAFT_TEXT)
    expect(getStructuredAgentSessionSendNotice(SESSION)).toBeNull()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-23T12:00:00.000Z'))
    localStorage.clear()
    clearNativeChatComposerDraftsForTests()
    clearRuntimeCompatibilityCache()
    replaceRuntimeEnvironmentRevisions([])
    updateNativeChatComposerDraft(draftScope, { text: DRAFT_TEXT, images: [] }, 'immediate')
    transport = installTransportStub()
    noteStructuredAgentSessionFence(SESSION, 4)
  })

  afterEach(() => {
    resetStructuredAgentSessionSendsForTests()
    clearRuntimeCompatibilityCache()
    replaceRuntimeEnvironmentRevisions([])
    clearNativeChatComposerDraftsForTests()
    vi.useRealTimers()
  })

  it('expires in FIFO behind a hung send without sending and unblocks successors', async () => {
    const first = sendStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'first-hung'
    })
    expect(first).not.toBeNull()
    await flush()
    expect(transport.localCalls).toHaveLength(1)

    const note = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'review note that expires in queue',
      expiresAt: Date.now() + 5_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    const successor = sendStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'follow-up-after-expired-note'
    })
    expect(note.clientMessageId).not.toBeNull()
    expect(successor).not.toBeNull()

    await vi.advanceTimersByTimeAsync(5_000)
    expect(await note.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: SESSION,
      clientMessageId: note.clientMessageId,
      reason: 'expired'
    })
    expect(
      getStructuredAgentSessionPendingSends(SESSION).some(
        (entry) => entry.clientMessageId === note.clientMessageId
      )
    ).toBe(false)
    expect(transport.localCalls.map((call) => sendTextOf(call.params))).toEqual(['first-hung'])
    expectDraftIntact()

    transport.localCalls[0]!.resolve(okSendEnvelope(first!.clientMessageId))
    expect(await first!.outcome).toBe('recorded')
    await flush()

    expect(transport.localCalls.map((call) => sendTextOf(call.params))).toEqual([
      'first-hung',
      'follow-up-after-expired-note'
    ])
    transport.localCalls[1]!.resolve(okSendEnvelope(successor!.clientMessageId))
    expect(await successor!.outcome).toBe('recorded')
    expect(vi.getTimerCount()).toBe(0)
    expectDraftIntact()
  })

  it('re-verifies eligibility and runs async precheck after FIFO dequeue', async () => {
    const first = sendStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'first-turn'
    })
    await flush()

    let eligible = true
    const precheckCalledForIneligible = vi.fn(async () => ({ ok: true as const }))
    const ineligibleNote = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'blocked while queued',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => (eligible ? { ok: true } : { ok: false, reason: 'approval-pending' }),
      precheck: precheckCalledForIneligible
    })

    let resolvePrecheck!: (verdict: { ok: true } | { ok: false; reason?: string }) => void
    let precheckSignal: AbortSignal | undefined
    const staleNote = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'stale authoritative version',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true }),
      precheck: (signal) => {
        precheckSignal = signal
        return new Promise((resolve) => {
          resolvePrecheck = resolve
        })
      }
    })

    const tail = sendStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'tail-ordinary'
    })
    expect(precheckSignal).toBeUndefined()

    eligible = false
    transport.localCalls[0]!.resolve(okSendEnvelope(first!.clientMessageId))
    expect(await first!.outcome).toBe('recorded')
    expect(await ineligibleNote.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: SESSION,
      clientMessageId: ineligibleNote.clientMessageId,
      reason: 'ineligible',
      guardReason: 'approval-pending'
    })
    expect(precheckCalledForIneligible).not.toHaveBeenCalled()

    await flush()
    expect(precheckSignal?.aborted).toBe(false)
    expect(transport.localCalls).toHaveLength(1)
    resolvePrecheck({ ok: false, reason: 'notes-version-stale' })

    expect(await staleNote.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: SESSION,
      clientMessageId: staleNote.clientMessageId,
      reason: 'precheck-failed',
      guardReason: 'notes-version-stale'
    })
    await flush()
    expect(transport.localCalls.map((call) => sendTextOf(call.params))).toEqual([
      'first-turn',
      'tail-ordinary'
    ])
    transport.localCalls[1]!.resolve(okSendEnvelope(tail!.clientMessageId))
    expect(await tail!.outcome).toBe('recorded')
    expect(vi.getTimerCount()).toBe(0)
    expectDraftIntact()
  })

  it('aborts a hung async precheck on expiry and ignores its late approval', async () => {
    let resolvePrecheck!: (verdict: { ok: true }) => void
    let observedSignal: AbortSignal | undefined
    const note = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'expires during precheck',
      expiresAt: Date.now() + 3_000,
      verifyBeforeSend: () => ({ ok: true }),
      precheck: (signal) => {
        observedSignal = signal
        return new Promise((resolve) => {
          resolvePrecheck = resolve
        })
      }
    })
    await flush()
    expect(observedSignal?.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(3_000)
    expect(observedSignal?.aborted).toBe(true)
    expect(await note.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: SESSION,
      clientMessageId: note.clientMessageId,
      reason: 'expired'
    })

    resolvePrecheck({ ok: true })
    await flush()
    expect(transport.localCalls).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    expectDraftIntact()
  })

  it('reaches real beforeSend on paired env with pins and blocks late invalidation', async () => {
    forgetStructuredAgentSessionFence(SESSION)
    replaceRuntimeEnvironmentRevisions([{ id: PAIRED_ENV, createdAt: 10, pairingRevision: 7 }])

    let verifyCalls = 0
    const blockedAtBeforeSend = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: PAIRED,
      text: 'fails right inside beforeSend',
      expectedEnvironmentRuntimeId: 'rt-7',
      expectedEnvironmentPairingRevision: 7,
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => {
        verifyCalls += 1
        // Calls 1..4 pass admission, precheck, compat, and history beforeSend; call 5 is agentSession.send beforeSend.
        return verifyCalls >= 5 ? { ok: false, reason: 'tab-moved-at-wire' } : { ok: true }
      }
    })
    await flush()
    expect(transport.envCalls).toHaveLength(1)
    expect(transport.envCalls[0]).toMatchObject({
      selector: PAIRED_ENV,
      method: 'status.get',
      expectedEnvironmentPairingRevision: 7
    })
    transport.envCalls[0]!.resolve(statusEnvelope('rt-7'))
    await flush()

    expect(transport.envSubscribes).toHaveLength(1)
    expect(transport.envSubscribes[0]).toMatchObject({
      method: 'agentSession.history',
      expectedEnvironmentRuntimeId: 'rt-7',
      expectedEnvironmentPairingRevision: 7
    })
    transport.envSubscribes[0]!.onResponse({
      id: 'agentSession.history',
      ok: true,
      result: { ok: true, page: { fence: 9 } }
    })

    expect(await blockedAtBeforeSend.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: SESSION,
      clientMessageId: blockedAtBeforeSend.clientMessageId,
      reason: 'ineligible',
      guardReason: 'tab-moved-at-wire'
    })
    expect(verifyCalls).toBe(5)
    expect(transport.envCalls.filter((call) => call.method === 'agentSession.send')).toHaveLength(0)
    expectDraftIntact()

    const succeeded = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: PAIRED,
      text: 'pinned paired note',
      expectedEnvironmentRuntimeId: 'rt-7',
      expectedEnvironmentPairingRevision: 7,
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    await flush()
    const sendReq = transport.envCalls.find((call) => call.method === 'agentSession.send')
    expect(sendReq).toBeDefined()
    expect(sendReq).toMatchObject({
      selector: PAIRED_ENV,
      method: 'agentSession.send',
      expectedEnvironmentRuntimeId: 'rt-7',
      expectedEnvironmentPairingRevision: 7
    })
    expect(sendTextOf(sendReq!.params)).toBe('pinned paired note')
    expect(() => JSON.stringify(sendReq!.params)).not.toThrow()
    expect(
      typeof sendReq?.params === 'object' && sendReq.params !== null
        ? Object.keys(sendReq.params).sort()
        : []
    ).toEqual(['body', 'envelope'])
    sendReq!.resolve(okSendEnvelope(succeeded.clientMessageId!))
    expect(await succeeded.settlement).toEqual({
      kind: 'recorded',
      sessionId: SESSION,
      clientMessageId: succeeded.clientMessageId,
      source: 'reply',
      disposition: 'dispatched'
    })
    expect(vi.getTimerCount()).toBe(0)

    const runtimeMismatch = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: PAIRED,
      text: 'wrong runtime pin',
      expectedEnvironmentRuntimeId: 'rt-other',
      expectedEnvironmentPairingRevision: 7,
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    expect(await runtimeMismatch.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: SESSION,
      clientMessageId: runtimeMismatch.clientMessageId,
      reason: 'runtime-mismatch'
    })
    expect(transport.envCalls.filter((call) => call.method === 'agentSession.send')).toHaveLength(1)

    const rePaired = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: PAIRED,
      text: 'repaired before forward',
      expectedEnvironmentRuntimeId: 'rt-7',
      expectedEnvironmentPairingRevision: 7,
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    await flush()
    const pairedSends = transport.envCalls.filter((call) => call.method === 'agentSession.send')
    expect(pairedSends).toHaveLength(2)
    pairedSends[1]!.resolve({
      id: 'agentSession.send',
      ok: false,
      error: {
        code: 'runtime_environment_changed',
        message: 'Runtime environment pairing changed; refresh and try again'
      }
    })
    expect(await rePaired.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: SESSION,
      clientMessageId: rePaired.clientMessageId,
      reason: 'runtime-environment-changed'
    })
    expectDraftIntact()
  })

  it('separates pre-issue cancel/drop from post-issue drop, timeout, and refusal', async () => {
    const blocker = sendStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'blocker'
    })
    await flush()

    const stoppedQueued = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'cancel before send',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    expect(stoppedQueued.cancelBeforeSend()).toBe(true)
    expect(await stoppedQueued.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: SESSION,
      clientMessageId: stoppedQueued.clientMessageId,
      reason: 'stopped'
    })

    const droppedQueued = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'drop before send',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    dropStructuredAgentSessionSends(SESSION)
    expect(await droppedQueued.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: SESSION,
      clientMessageId: droppedQueued.clientMessageId,
      reason: 'dropped-before-send'
    })
    expect(await blocker!.outcome).toBe('dropped')

    // Post-issue retirement via dropStructuredAgentSessionSends MUST settle as possibly-sent, never not-delivered.
    noteStructuredAgentSessionFence(SESSION, 4)
    const droppedAfterIssue = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'issued then provisional chat retired',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    await flush()
    expect(transport.localCalls).toHaveLength(2)
    expect(droppedAfterIssue.cancelBeforeSend()).toBe(false)
    dropStructuredAgentSessionSends(SESSION)
    expect(await droppedAfterIssue.settlement).toEqual({
      kind: 'possibly-sent',
      sessionId: SESSION,
      clientMessageId: droppedAfterIssue.clientMessageId,
      reason: 'dropped-after-send'
    })
    transport.localCalls[1]!.reject(new Error('late disconnect'))
    await flush()
    expect(transport.localCalls).toHaveLength(2)
    expectDraftIntact()

    // Post-issue timeout settles once as possibly-sent without resend, and late exact reply reconciles pending entry.
    noteStructuredAgentSessionFence(SESSION, 4)
    const timedOut = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'issued then timed out',
      expiresAt: Date.now() + 4_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    await flush()
    expect(transport.localCalls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(await timedOut.settlement).toEqual({
      kind: 'possibly-sent',
      sessionId: SESSION,
      clientMessageId: timedOut.clientMessageId,
      reason: 'timeout'
    })
    expect(runtimes.has(timedOut.clientMessageId!)).toBe(false)
    expect(getStructuredAgentSessionPendingSends(SESSION)[0]?.phase).toBe('unconfirmed')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(transport.localCalls).toHaveLength(3)
    transport.localCalls[2]!.resolve(okSendEnvelope(timedOut.clientMessageId!))
    await flush()
    expect(getStructuredAgentSessionPendingSends(SESSION)).toEqual([])
    expectDraftIntact()

    // Transport error & ledger-only missing-submission row both settle as possibly-sent (zero resend).
    const lostReply = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'lost receipt',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    await flush()
    transport.localCalls[3]!.reject(new Error('connection closed'))
    expect(await lostReply.settlement).toEqual({
      kind: 'possibly-sent',
      sessionId: SESSION,
      clientMessageId: lostReply.clientMessageId,
      reason: 'unconfirmed'
    })

    const missingRow = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'ledger-only row',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    await flush()
    transport.localCalls[4]!.resolve({
      id: 'agentSession.send',
      ok: true,
      result: {
        ok: true,
        replayed: false,
        fence: 4,
        cursor: { epoch: 'e', sequence: 3 },
        value: {
          clientMessageId: missingRow.clientMessageId!,
          submission: makeSubmission(missingRow.clientMessageId!, 'unknown', {
            reason: STRUCTURED_AGENT_SESSION_SUBMISSION_MISSING
          })
        }
      }
    })
    expect(await missingRow.settlement).toEqual({
      kind: 'possibly-sent',
      sessionId: SESSION,
      clientMessageId: missingRow.clientMessageId,
      reason: 'unconfirmed'
    })

    // Definite host refusal proves not-recorded and never touches target composer draft.
    const refused = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'host refused',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    await flush()
    transport.localCalls[5]!.resolve({
      id: 'agentSession.send',
      ok: true,
      result: {
        ok: false,
        refusal: {
          code: 'agent_session_conflict',
          message: 'busy',
          details: { reason: 'chatStarting' }
        }
      }
    })
    expect(await refused.settlement).toMatchObject({
      kind: 'not-delivered',
      proof: 'not-recorded',
      sessionId: SESSION,
      clientMessageId: refused.clientMessageId
    })
    expect(transport.localCalls).toHaveLength(6)
    expectDraftIntact()
  })

  it('handles journal confirm, mismatched receipt, shared-bot refusal, and holds', async () => {
    const journalConfirmed = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'confirmed by journal first',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    await flush()
    settleStructuredAgentSessionSendsFromJournal(
      SESSION,
      [makeSubmission(journalConfirmed.clientMessageId!, 'accepted')],
      []
    )
    expect(await journalConfirmed.settlement).toEqual({
      kind: 'recorded',
      sessionId: SESSION,
      clientMessageId: journalConfirmed.clientMessageId,
      source: 'journal',
      disposition: 'dispatched'
    })
    transport.localCalls[0]!.reject(new Error('late timeout ignored'))
    await flush()
    expect(transport.localCalls).toHaveLength(1)

    const mismatched = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'mismatched reply id',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    await flush()
    transport.localCalls[1]!.resolve(okSendEnvelope(mismatched.clientMessageId!, 'other-msg-id'))
    expect(await mismatched.settlement).toEqual({
      kind: 'possibly-sent',
      sessionId: SESSION,
      clientMessageId: mismatched.clientMessageId,
      reason: 'unconfirmed'
    })

    // Shared-bot host target is never expanded into a sendable guarded target.
    Object.assign(window.api, {
      sharedBotHosts: {
        list: async () => ({ hosts: [{ environmentId: 'shared-env' }], sharing: true }),
        onChanged: () => () => {}
      }
    })
    const uninstallShared = installSharedBotHostCatalog()
    await flush()
    const sharedAttempt = sendGuardedStructuredAgentSessionMessage({
      sessionId: 'shared-session-1',
      target: { kind: 'environment', environmentId: 'shared-env' },
      text: 'never hold notes in cloud',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    expect(sharedAttempt.clientMessageId).toBeNull()
    expect(await sharedAttempt.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: 'shared-session-1',
      clientMessageId: null,
      reason: 'unsupported-target'
    })
    expect(transport.envCalls).toHaveLength(0)
    uninstallShared()

    // /clear hold blocks both direct admission and FIFO dequeue.
    const releaseHold = holdStructuredAgentSessionSends(SESSION)
    const heldDirect = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'blocked by clear hold',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    expect(await heldDirect.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: SESSION,
      clientMessageId: null,
      reason: 'held'
    })
    releaseHold()

    const inFlight = sendStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'ordinary before clear'
    })
    await flush()
    const queuedBeforeHold = sendGuardedStructuredAgentSessionMessage({
      sessionId: SESSION,
      target: LOCAL,
      text: 'queued then held by clear',
      expiresAt: Date.now() + 10_000,
      verifyBeforeSend: () => ({ ok: true })
    })
    const releaseLaterHold = holdStructuredAgentSessionSends(SESSION)
    transport.localCalls[2]!.resolve(okSendEnvelope(inFlight!.clientMessageId))
    expect(await queuedBeforeHold.settlement).toEqual({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId: SESSION,
      clientMessageId: queuedBeforeHold.clientMessageId,
      reason: 'held'
    })
    releaseLaterHold()
    expect(transport.localCalls).toHaveLength(3)
    expectDraftIntact()
  })
})
