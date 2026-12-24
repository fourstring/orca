import { AGENT_PROMPT_SUBMIT } from '../../../../shared/agent-launch/startup/agent-prompt-injection'
import type { TerminalInputKind } from '../../../../shared/terminal/input/terminal-input-kind'
import {
  writeRefused,
  writeUnverifiable,
  type WriteSettlement
} from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import type {
  RuntimeTerminalPromptDelivery,
  RuntimeTerminalSend
} from '../../../../shared/terminal/runtime/runtime-terminal-send-contract'
import type {
  RuntimePtyController,
  RuntimePtySettledWriteOptions
} from '../lifecycle/runtime-pty-controller-contract'
import type { RuntimeAgentPromptWriteOptions } from './agent-prompt-write-options'

export type TerminalAgentPromptWriteResult = {
  accepted?: boolean
  submits: number
  bytesWritten: number
  prompt?: RuntimeTerminalPromptDelivery
  writeSettlement?: WriteSettlement
}

export type TerminalPromptRequestBinding = {
  ptyId: string
  processIncarnation: string
  generation: number
}

type PromptBindingRuntime = {
  getTerminalPromptRequestBinding: (handle: string) => TerminalPromptRequestBinding
}

export function isTerminalSendGuardReasonError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    message.includes('terminal_guard_permission') ||
    message.includes('terminal_guard_approval_unseen') ||
    message.includes('terminal_guard_no_agent')
  )
}

export function buildUncertainAgentPromptWriteResult(
  settlement?: WriteSettlement
): TerminalAgentPromptWriteResult {
  return {
    accepted: false,
    submits: 0,
    bytesWritten: 0,
    writeSettlement:
      settlement?.outcome === 'unverifiable' && settlement.bytesHandedToTransport
        ? settlement
        : writeUnverifiable('partial_write', true)
  }
}

export function toRuntimeTerminalPromptSend(
  handle: string,
  delivery: TerminalAgentPromptWriteResult
): RuntimeTerminalSend {
  const accepted = delivery.accepted !== false
  return {
    handle,
    accepted,
    bytesWritten: accepted ? delivery.bytesWritten : 0,
    ...(delivery.writeSettlement ? { writeSettlement: delivery.writeSettlement } : {}),
    ...(accepted && delivery.prompt ? { prompt: delivery.prompt } : {})
  }
}

export type SettledAgentPromptWriteOutcome =
  | { ok: true }
  | { ok: false; settlement: WriteSettlement; queuedRefusalError?: unknown }

export async function writeAgentPromptBytesSettled(args: {
  controller: Pick<RuntimePtyController, 'writeWithSettlement'> | null
  ptyId: string
  data: string
  inputKind: Exclude<TerminalInputKind, 'query-reply'>
  beforeQueuedWrite?: () => void | Promise<void>
}): Promise<SettledAgentPromptWriteOutcome> {
  if (!args.controller?.writeWithSettlement) {
    return { ok: false, settlement: writeRefused('provider_cannot_settle') }
  }
  const queuedRefusal: { current: { error: unknown } | null } = { current: null }
  const settledOptions: RuntimePtySettledWriteOptions | undefined = args.beforeQueuedWrite
    ? {
        beforeQueuedWrite: async (): Promise<void> => {
          try {
            await args.beforeQueuedWrite!()
          } catch (error) {
            queuedRefusal.current = { error }
            throw error
          }
        }
      }
    : undefined
  try {
    const settlement = await args.controller.writeWithSettlement(
      args.ptyId,
      args.data,
      args.inputKind,
      undefined,
      settledOptions
    )
    if (settlement.outcome === 'accepted') {
      return { ok: true }
    }
    const refusal = queuedRefusal.current
    return {
      ok: false,
      settlement,
      ...(refusal && settlement.outcome === 'refused' ? { queuedRefusalError: refusal.error } : {})
    }
  } catch (error) {
    const refusal = queuedRefusal.current
    if (refusal !== null && error === refusal.error) {
      return {
        ok: false,
        settlement: writeRefused('provider_refused_write'),
        queuedRefusalError: error
      }
    }
    return { ok: false, settlement: writeUnverifiable('provider_threw_after_handoff', true) }
  }
}

export async function writeInitialSettledAgentPromptBytes(args: {
  controller: Pick<RuntimePtyController, 'writeWithSettlement'> | null
  ptyId: string
  data: string
  inputKind: Exclude<TerminalInputKind, 'query-reply'>
  beforeQueuedWrite: () => Promise<void>
  onDiscard: () => void
  isLifecycleAborted: () => boolean
}): Promise<TerminalAgentPromptWriteResult | null> {
  const outcome = await writeAgentPromptBytesSettled(args)
  if (outcome.ok) {
    return null
  }
  const { settlement } = outcome
  if (
    settlement.outcome === 'refused' ||
    (settlement.outcome === 'unverifiable' && !settlement.bytesHandedToTransport) ||
    args.isLifecycleAborted()
  ) {
    args.onDiscard()
  }
  if (
    settlement.outcome === 'refused' &&
    outcome.queuedRefusalError !== undefined &&
    isTerminalSendGuardReasonError(outcome.queuedRefusalError)
  ) {
    throw outcome.queuedRefusalError
  }
  return { accepted: false, submits: 0, bytesWritten: 0, writeSettlement: settlement }
}

export function writeAgentPromptResubmitEnter(
  controller: Pick<RuntimePtyController, 'write' | 'writeWithSettlement'> | null,
  ptyId: string,
  options: Pick<
    RuntimeAgentPromptWriteOptions,
    'inputKind' | 'requireWriteSettlement' | 'expectedIncarnationId'
  >,
  beforeQueuedWrite: () => void
): boolean | Promise<boolean> {
  if (!(options.requireWriteSettlement || options.expectedIncarnationId !== undefined)) {
    return Boolean(controller?.write(ptyId, AGENT_PROMPT_SUBMIT, options.inputKind))
  }
  return writeAgentPromptBytesSettled({
    controller,
    ptyId,
    data: AGENT_PROMPT_SUBMIT,
    inputKind: options.inputKind,
    beforeQueuedWrite
  }).then((outcome) => outcome.ok)
}

export function createAgentPromptDeliverWriters(args: {
  controller: Pick<RuntimePtyController, 'write' | 'writeWithSettlement'> | null
  ptyId: string
  pastePayload: string
  inputKind: Exclude<TerminalInputKind, 'query-reply'>
  useSettledWrite: boolean
  assertPasteAdmitted: () => void
  lastWrite: () => Promise<void>
  assertWritable: () => void
  assertSubmitSafe: () => void
  onFailedSettlement: (settlement: WriteSettlement) => void
}): {
  writePaste: () => boolean | Promise<boolean>
  writeSubmit: (bytes: string) => boolean | Promise<boolean>
} {
  const settled = (data: string, beforeQueuedWrite: () => Promise<void>): Promise<boolean> =>
    writeAgentPromptBytesSettled({
      controller: args.controller,
      ptyId: args.ptyId,
      data,
      inputKind: args.inputKind,
      beforeQueuedWrite
    }).then((outcome) => {
      if (!outcome.ok) {
        args.onFailedSettlement(outcome.settlement)
      }
      return outcome.ok
    })
  return {
    writePaste: () => {
      args.assertPasteAdmitted()
      return args.useSettledWrite
        ? settled(args.pastePayload, async () => {
            await args.lastWrite()
            args.assertPasteAdmitted()
            args.assertWritable()
          })
        : Boolean(args.controller?.write(args.ptyId, args.pastePayload, args.inputKind))
    },
    writeSubmit: (bytes) =>
      args.useSettledWrite
        ? settled(bytes, async () => {
            await args.lastWrite()
            args.assertWritable()
            args.assertSubmitSafe()
          })
        : Boolean(args.controller?.write(args.ptyId, bytes, args.inputKind))
  }
}

export function readFencedTerminalPromptBinding(
  runtime: PromptBindingRuntime,
  handle: string,
  expectedIncarnationId: string
): TerminalPromptRequestBinding | null {
  try {
    const binding = runtime.getTerminalPromptRequestBinding(handle)
    return binding.processIncarnation === expectedIncarnationId ? binding : null
  } catch {
    return null
  }
}

export function attachFencedUnsupportedTerminalPromptReceipt<TRuntime extends PromptBindingRuntime>(
  runtime: TRuntime,
  handle: string,
  requestId: string,
  send: RuntimeTerminalSend,
  expectedIncarnationId: string | undefined,
  preWriteBinding: TerminalPromptRequestBinding | null,
  ensureUnfenced: (
    runtime: TRuntime,
    handle: string,
    requestId: string,
    send: RuntimeTerminalSend
  ) => RuntimeTerminalSend
): RuntimeTerminalSend {
  if (send.prompt || send.accepted !== true) {
    return send
  }
  if (expectedIncarnationId === undefined) {
    return ensureUnfenced(runtime, handle, requestId, send)
  }
  const binding =
    preWriteBinding ?? readFencedTerminalPromptBinding(runtime, handle, expectedIncarnationId)
  if (!binding) {
    return send
  }
  return {
    ...send,
    prompt: {
      requestId,
      stages: ['input_accepted'],
      provider: 'unsupported',
      observation: 'unsupported',
      processIncarnation: binding.processIncarnation,
      generation: binding.generation,
      baselineWorkingSequence: 0
    }
  }
}
