import { vi } from 'vitest'
import type { AgentJournalSubmission } from '../../../../../shared/agent-session/journal/agent-session-journal-types'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import type { RuntimeCapability } from '../../../../../shared/remote-runtime/protocol/protocol-version'
import { SendParams } from '../../../../../shared/rpc-contract/structured-agent-session/structured-agent-session-params'
import { WRITE_ACCEPTED } from '../../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import {
  WINDOW_KEY,
  HOST_TERM_TAB_ID,
  LEAF_1,
  LEAF_2,
  HANDLE_1,
  HANDLE_2,
  INC_1,
  INC_2,
  DISPLAY,
  makeStatus,
  FULL_CAPABILITIES
} from './window-note-test-data'

const okRpc = (id: string, result: unknown, runtimeId: string) => ({
  id,
  ok: true,
  result,
  _meta: { runtimeId }
})

const makeLiveTerminal = (
  handle: string,
  leafId: string,
  ptyId: string,
  incarnationId: string,
  paneTitle?: string
) => ({
  handle,
  tabId: HOST_TERM_TAB_ID,
  leafId,
  ptyId,
  incarnationId,
  connected: true,
  writable: true,
  ...(paneTitle ? { paneTitle } : {})
})

export const makeAcceptedSendReply = (clientMessageId: string, runtimeId: string, sequence = 1) => {
  const submission: AgentJournalSubmission = {
    clientMessageId,
    fence: 4,
    payloadFingerprint: 'fp-1',
    dispatchState: 'accepted',
    providerItemId: null,
    reason: null,
    submittedAt: 1,
    resolvedAt: null
  }
  return okRpc(
    'agentSession.send',
    {
      ok: true,
      replayed: false,
      fence: 4,
      cursor: { epoch: 'ep-1', sequence },
      value: { clientMessageId, submission }
    },
    runtimeId
  )
}

export const makeRefusalReply = (
  code: string,
  runtimeId: string,
  details?: Record<string, unknown>
) =>
  okRpc(
    'agentSession.send',
    { ok: false, refusal: { code, message: code, ...(details ? { details } : {}) } },
    runtimeId
  )

type RecordedCall = {
  method: string
  params?: Record<string, unknown>
  expectedEnvironmentPairingRevision?: number
  expectedEnvironmentRuntimeId?: string
}

export function installPairedApi(config: {
  hostNotes: () => readonly DiffComment[]
  capabilities?: () => readonly RuntimeCapability[]
  runtimeId?: () => string
  terminalPaneTitles?: () => readonly [string | undefined, string | undefined]
  secondIncarnation?: () => string
  onAgentStatus?: (count: number) => void
  permissionAtStatus?: number
  onTerminalSend?: (
    params: Record<string, unknown>,
    count: number
  ) => { accepted: boolean; writeSettlement?: typeof WRITE_ACCEPTED }
  onAgentSessionSend?: (clientMessageId: string, count: number) => Promise<unknown> | unknown
}) {
  const calls: RecordedCall[] = []
  const terminalWrites: string[] = []
  const chatSends: { sessionId: string; text: string; clientMessageId: string }[] = []
  let agentStatusCalls = 0
  let terminalSendCalls = 0
  let chatSendCalls = 0
  const getRuntimeId = config.runtimeId ?? (() => DISPLAY.server.runtimeId)
  const getCapabilities = config.capabilities ?? (() => FULL_CAPABILITIES)
  const handleRpc = async (req: {
    selector: string
    method: string
    params?: Record<string, unknown>
    expectedEnvironmentPairingRevision?: number
    expectedEnvironmentRuntimeId?: string
  }) => {
    calls.push(req)
    const rt = getRuntimeId()
    if (req.expectedEnvironmentRuntimeId !== undefined && req.expectedEnvironmentRuntimeId !== rt) {
      return {
        id: req.method,
        ok: false,
        error: { code: 'runtime_environment_changed', message: 'Runtime changed' },
        _meta: { runtimeId: rt }
      }
    }
    if (req.method === 'status.get') {
      return okRpc('status.get', makeStatus(rt, getCapabilities()), rt)
    }
    if (req.method === 'worktree.show') {
      return okRpc('worktree.show', { worktree: { diffComments: [...config.hostNotes()] } }, rt)
    }
    if (req.method === 'terminal.list') {
      const [paneTitle1, paneTitle2] = config.terminalPaneTitles?.() ?? [undefined, undefined]
      return okRpc(
        'terminal.list',
        {
          terminals: [
            makeLiveTerminal(HANDLE_1, LEAF_1, 'host-pty-1', INC_1, paneTitle1),
            makeLiveTerminal(
              HANDLE_2,
              LEAF_2,
              'host-pty-2',
              config.secondIncarnation?.() ?? INC_2,
              paneTitle2
            )
          ]
        },
        rt
      )
    }
    if (req.method === 'terminal.agentStatus') {
      agentStatusCalls += 1
      config.onAgentStatus?.(agentStatusCalls)
      const status = agentStatusCalls === config.permissionAtStatus ? 'permission' : 'idle'
      return okRpc(
        'terminal.agentStatus',
        { agentStatus: { handle: req.params?.terminal, isRunningAgent: true, status } },
        rt
      )
    }
    if (req.method === 'terminal.send') {
      terminalSendCalls += 1
      const params = req.params ?? {}
      const payload =
        (typeof params.text === 'string' ? params.text : '') + (params.enter ? '\r' : '')
      const outcome = config.onTerminalSend
        ? config.onTerminalSend(params, terminalSendCalls)
        : { accepted: true, writeSettlement: WRITE_ACCEPTED }
      if (outcome.accepted) {
        terminalWrites.push(payload)
      }
      const send = {
        handle: params.terminal,
        accepted: outcome.accepted,
        bytesWritten: outcome.accepted ? payload.length : 0,
        ...(outcome.writeSettlement ? { writeSettlement: outcome.writeSettlement } : {})
      }
      return okRpc('terminal.send', { send }, rt)
    }
    if (req.method === 'agentSession.send') {
      chatSendCalls += 1
      const { envelope, body } = SendParams.parse(req.params)
      const { sessionId, clientOperationId: clientMessageId } = envelope
      const [block] = body.blocks
      if (body.blocks.length !== 1 || block?.type !== 'text') {
        throw new Error('Expected a single text block for notes')
      }
      chatSends.push({ sessionId, text: block.text, clientMessageId })
      return config.onAgentSessionSend
        ? await config.onAgentSessionSend(clientMessageId, chatSendCalls)
        : makeAcceptedSendReply(clientMessageId, rt, chatSendCalls)
    }
    throw new Error(`Unexpected RPC method: ${req.method}`)
  }
  vi.stubGlobal('api', {
    ownership: { windowKey: WINDOW_KEY, windowKind: 'tab' },
    runtimeEnvironments: {
      call: handleRpc,
      subscribe: async (
        req: Parameters<typeof handleRpc>[0],
        cb: { onResponse: (r: unknown) => void; onError: (e: { message: string }) => void }
      ) => {
        void handleRpc(req).then(
          (res) => cb.onResponse(res),
          (err) => cb.onError({ message: err instanceof Error ? err.message : String(err) })
        )
        return { unsubscribe: () => {} }
      },
      cancelSubscription: async () => undefined
    }
  })
  return { calls, terminalWrites, chatSends }
}
