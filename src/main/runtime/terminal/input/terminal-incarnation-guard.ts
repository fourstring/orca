import {
  agentPromptTakesLeadLine,
  buildAgentPromptPasteBytes
} from '../../../../shared/agent-launch/startup/agent-prompt-injection'
import {
  writtenTerminalInputBytes,
  type TerminalInputEncoding
} from '../../../../shared/terminal/input/terminal-binary-input'
import { wrapTerminalBracketedPasteText } from '../../../../shared/terminal/input/terminal-bracketed-paste-text'
import type { WriteSettlement } from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import type { RuntimeTerminalSend } from '../../../../shared/terminal/runtime/runtime-terminal-send-contract'
import {
  toRuntimeTerminalPromptSend,
  type TerminalAgentPromptWriteResult
} from './terminal-agent-prompt-settlement'
import type { TerminalHandleRecord } from '../identity/terminal-handle-records'
import type {
  RuntimeLeafRecord,
  RuntimePtyWorktreeRecord
} from '../records/runtime-terminal-state-records'
import type { PtyPane } from '../surface/pty-pane-query'
import {
  ptyHoldsRecordedSurface,
  type PtySurfaceTopology
} from '../surface/pty-recorded-surface-topology'
import { getTerminalState } from '../wait/terminal-wait-results'
import type { RuntimeAgentPromptWriteOptions } from './agent-prompt-write-options'
import type { RuntimeTerminalWriteOptions } from './runtime-terminal-writer'
import { isShellInFront } from './terminal-command-paint-record'
import {
  assertTerminalInputWithinLimitWithYield,
  buildTerminalSendPayload
} from './terminal-send-payload'

export type TerminalIncarnationGuardOptions = {
  expectedPtyId?: string
  requireWritable?: boolean
}

export type TerminalIncarnationGuardState = {
  isSlept: (handle: string) => boolean
  getLivePty: (
    handle: string
  ) => { record: TerminalHandleRecord; pty: RuntimePtyWorktreeRecord } | null
  getLiveLeaf: (handle: string) => { record: TerminalHandleRecord; leaf: RuntimeLeafRecord }
  getLeaf: (tabId: string, leafId: string) => RuntimeLeafRecord | undefined
  getPty: (ptyId: string) => RuntimePtyWorktreeRecord | undefined
  paneOfPty: (pty: RuntimePtyWorktreeRecord) => PtyPane
  isStopRequested: (ptyId: string) => boolean
  surfaceTopology: PtySurfaceTopology
}

const INCARNATION_REFUSAL_CODES = [
  'terminal_handle_stale',
  'terminal_not_writable',
  'terminal_gone',
  'terminal_exited'
] as const

export function isTerminalIncarnationRefusalError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return INCARNATION_REFUSAL_CODES.some((code) => message.includes(code))
}

export function agentPromptWriteOptsIn(options: RuntimeAgentPromptWriteOptions): boolean {
  return options.onPermission === 'wait' || options.expectedBinding !== undefined
}

export function buildAgentPromptPayloadForPty(
  prompt: string,
  options: RuntimeAgentPromptWriteOptions,
  pty: RuntimePtyWorktreeRecord | undefined
): string {
  if (options.inputKind === 'launch') {
    return wrapTerminalBracketedPasteText(prompt)
  }
  const agent =
    pty?.foregroundAgent ??
    pty?.launchAgent ??
    (pty && !isShellInFront(pty) ? pty.launchCommandAgent : null)
  return buildAgentPromptPasteBytes(
    prompt,
    agentPromptTakesLeadLine(agent) ? options.leadLine : undefined
  )
}

export function buildRuntimeTerminalSendResult(
  handle: string,
  payload: string,
  encoding: TerminalInputEncoding | undefined,
  hostPlatform: NodeJS.Platform,
  writeSettlement: WriteSettlement | undefined
): RuntimeTerminalSend {
  const accepted = !writeSettlement || writeSettlement.outcome === 'accepted'
  const bytesWritten = accepted ? writtenTerminalInputBytes(payload, encoding, hostPlatform) : 0
  return { handle, accepted, ...(writeSettlement ? { writeSettlement } : {}), bytesWritten }
}

export function verifyExactLiveTerminalIncarnation(
  state: TerminalIncarnationGuardState,
  handle: string,
  expectedIncarnationId: string,
  options: TerminalIncarnationGuardOptions = {}
): string {
  const requireWritable = options.requireWritable === true
  if (!expectedIncarnationId || state.isSlept(handle)) {
    throw new Error('terminal_handle_stale')
  }
  const livePty = state.getLivePty(handle)
  if (livePty) {
    const { record, pty } = livePty
    if (
      (options.expectedPtyId !== undefined && pty.ptyId !== options.expectedPtyId) ||
      !pty.incarnationId ||
      pty.incarnationId !== expectedIncarnationId
    ) {
      throw new Error('terminal_handle_stale')
    }
    const recorded = state.paneOfPty(pty)
    if (
      recorded.tabId &&
      recorded.paneKey &&
      !ptyHoldsRecordedSurface(pty.ptyId, recorded, state.surfaceTopology)
    ) {
      throw new Error('terminal_handle_stale')
    }
    if (!record.tabId.startsWith('pty:')) {
      const leaf = state.getLeaf(record.tabId, record.leafId)
      if (leaf) {
        if (leaf.ptyId !== pty.ptyId || leaf.ptyGeneration !== record.ptyGeneration) {
          throw new Error('terminal_handle_stale')
        }
        if (requireWritable && (!leaf.connected || !leaf.writable)) {
          throw new Error('terminal_not_writable')
        }
        if (!requireWritable && getTerminalState(leaf) !== 'running') {
          throw new Error('terminal_exited')
        }
      }
    }
    if (!pty.connected) {
      throw new Error(requireWritable ? 'terminal_not_writable' : 'terminal_gone')
    }
    if (requireWritable && state.isStopRequested(pty.ptyId)) {
      throw new Error('terminal_not_writable')
    }
    return pty.ptyId
  }

  const { leaf } = state.getLiveLeaf(handle)
  if (!requireWritable && getTerminalState(leaf) !== 'running') {
    throw new Error('terminal_exited')
  }
  if (!leaf.ptyId) {
    throw new Error(requireWritable ? 'terminal_not_writable' : 'terminal_gone')
  }
  if (options.expectedPtyId !== undefined && leaf.ptyId !== options.expectedPtyId) {
    throw new Error('terminal_handle_stale')
  }
  const pty = state.getPty(leaf.ptyId)
  if (!pty || !pty.incarnationId || pty.incarnationId !== expectedIncarnationId) {
    throw new Error('terminal_handle_stale')
  }
  if (!pty.connected) {
    throw new Error(requireWritable ? 'terminal_not_writable' : 'terminal_gone')
  }
  if (requireWritable && (!leaf.connected || !leaf.writable || state.isStopRequested(pty.ptyId))) {
    throw new Error('terminal_not_writable')
  }
  return pty.ptyId
}

export async function sendFencedTerminalAfterPluginHooks(args: {
  handle: string
  action: { text?: string; enter?: boolean; interrupt?: boolean }
  options: RuntimeTerminalWriteOptions
  assertTarget: (expectedPtyId?: string) => string
  assertInputAdmitted: (ptyId: string) => void
  waitForReattach: (ptyId: string, options: RuntimeTerminalWriteOptions) => Promise<void>
  admitsSubmit: (
    ptyId: string,
    action: { enter?: boolean },
    options: RuntimeTerminalWriteOptions
  ) => Promise<boolean>
  writeAction: (
    ptyId: string,
    action: { text?: string; enter?: boolean; interrupt?: boolean },
    payload: string,
    options: RuntimeTerminalWriteOptions
  ) => Promise<WriteSettlement | undefined>
  getWriteHostPlatform: (ptyId: string) => NodeJS.Platform
}): Promise<RuntimeTerminalSend> {
  const { handle, action, options, assertTarget } = args
  const pinnedPtyId = assertTarget()
  await args.waitForReattach(pinnedPtyId, options)
  assertTarget(pinnedPtyId)
  const payload = buildTerminalSendPayload(action)
  if (payload === null) {
    throw new Error('invalid_terminal_send')
  }
  await assertTerminalInputWithinLimitWithYield(action.text)
  assertTarget(pinnedPtyId)
  if (!(await args.admitsSubmit(pinnedPtyId, action, options))) {
    return { handle, accepted: false, bytesWritten: 0 }
  }
  assertTarget(pinnedPtyId)
  const callerBeforeWrite = options.beforeWrite
  const callerAfterWrite = options.afterWrite
  let acceptedAnyChunk = false
  const settlement = await args.writeAction(pinnedPtyId, action, payload, {
    ...options,
    requireWriteSettlement: true,
    reportPartialWrite: true,
    beforeWrite: async (writePtyId, data) => {
      assertTarget(writePtyId)
      await callerBeforeWrite?.(writePtyId, data)
      assertTarget(writePtyId)
    },
    beforeQueuedWrite: async (writePtyId, data) => {
      assertTarget(writePtyId)
      await callerBeforeWrite?.(writePtyId, data)
      assertTarget(writePtyId)
      if (!acceptedAnyChunk) {
        args.assertInputAdmitted(writePtyId)
      }
    },
    afterWrite: async (writePtyId) => {
      acceptedAnyChunk = true
      await callerAfterWrite?.(writePtyId)
    }
  })
  return buildRuntimeTerminalSendResult(
    handle,
    payload,
    options.encoding,
    args.getWriteHostPlatform(pinnedPtyId),
    settlement
  )
}

export async function sendFencedAgentPromptAfterPluginHooks(args: {
  handle: string
  prompt: string
  signal: AbortSignal | undefined
  options: RuntimeAgentPromptWriteOptions
  optsIn: boolean
  payloadFor: (ptyId: string) => string
  assertTarget: (expectedPtyId?: string) => string
  waitForReattach: (ptyId: string, opts: { signal?: AbortSignal }) => Promise<void>
  getGeneration: (ptyId: string) => number
  assertGeneration: (ptyId: string, expected: number) => void
  submitOptIn: (
    ptyId: string,
    payload: string,
    options: RuntimeAgentPromptWriteOptions
  ) => Promise<RuntimeTerminalSend>
  serialize: <T>(
    ptyId: string,
    generation: number,
    signal: AbortSignal | undefined,
    submit: () => Promise<T>
  ) => Promise<T>
  writePrompt: (
    ptyId: string,
    generation: number,
    payload: string,
    options: RuntimeAgentPromptWriteOptions
  ) => Promise<TerminalAgentPromptWriteResult>
}): Promise<RuntimeTerminalSend> {
  const { handle, prompt, signal, assertTarget } = args
  const ptyId = assertTarget()
  await args.waitForReattach(ptyId, { signal })
  assertTarget(ptyId)
  const callerBeforeWrite = args.options.beforeWrite
  const fencedOptions: RuntimeAgentPromptWriteOptions = {
    ...args.options,
    requireWriteSettlement: true,
    reportPartialWrite: true,
    beforeWrite: async (writePtyId, data) => {
      assertTarget(writePtyId)
      await callerBeforeWrite?.(writePtyId, data)
      assertTarget(writePtyId)
    }
  }
  const payload = args.payloadFor(ptyId)
  await assertTerminalInputWithinLimitWithYield(payload)
  assertTarget(ptyId)
  if (args.optsIn) {
    return await args.submitOptIn(ptyId, payload, fencedOptions)
  }
  const generation = args.getGeneration(ptyId)
  const delivery = await args.serialize(ptyId, generation, signal, async () => {
    assertTarget(ptyId)
    args.assertGeneration(ptyId, generation)
    return await args.writePrompt(ptyId, generation, payload, {
      ...fencedOptions,
      promptForSchedule: prompt
    })
  })
  return toRuntimeTerminalPromptSend(handle, delivery)
}
