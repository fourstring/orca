import {
  AGENT_PROMPT_POST_PASTE_SUBMIT_DELAY_MS,
  AGENT_PROMPT_SUBMIT,
  getAgentPromptHeldSubmitBudgetMs,
  getAgentPromptSubmitDelayMs,
  resolveAgentPromptSubmitDelayForAgent
} from '../../../../shared/agent-launch/startup/agent-prompt-injection'
import type { TerminalAgent } from '../../../../shared/agent-status/identity/terminal-agent'
import {
  WRITE_ACCEPTED,
  type WriteSettlement
} from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import type {
  RuntimeTerminalPromptDelivery,
  RuntimeTerminalPromptSubmit,
  RuntimeTerminalPromptSubmitHold
} from '../../../../shared/terminal/runtime/runtime-terminal-send-contract'
import type {
  RuntimePtyWorktreeRecord,
  RuntimeVisibleTerminalState
} from '../records/runtime-terminal-state-records'
import { waitForAgentPromptDelay, waitForAgentPromptPromise } from './agent-prompt-signals'
import {
  buildAcceptedAgentPromptDelivery,
  resolveAgentPromptEffectTimeoutMs,
  settleAcceptedAgentPromptDelivery,
  verifyAgentPromptSubmission,
  type AgentPromptActivity,
  type AgentPromptTurnStartEvidence
} from './agent-prompt-submission-verification'
import type { RuntimeAgentPromptWriteOptions } from './agent-prompt-write-options'
import { isShellInFront } from './terminal-command-paint-record'
import {
  buildUncertainAgentPromptWriteResult,
  type TerminalAgentPromptWriteResult,
  type TerminalPromptRequestBinding
} from './terminal-agent-prompt-settlement'

const MAX_ANTIGRAVITY_EMPTY_COMPOSER_REPASTES = 1
const ANTIGRAVITY_EMPTY_COMPOSER_MIN_SETTLE_MS = 1500

export type AgentPromptSubmitGuardResult = {
  held: RuntimeTerminalPromptSubmitHold | null
  checkNow: ((current: AgentPromptActivity) => RuntimeTerminalPromptSubmitHold | null) | null
  screen: RuntimeVisibleTerminalState | null
}

/** Runs post-paste settle, submit guards, bounded Antigravity empty-composer re-paste, and Enter write. */
export async function deliverPastedAgentPromptSubmit(args: {
  initialPastedAt: number
  renderGate: { wait(): Promise<RuntimeTerminalPromptSubmit['renderWait']> } | null
  composerReady?: boolean
  pasteIngestMs: number
  pasteByteLength: number
  prompt: string | undefined
  writeHostPlatform: NodeJS.Platform
  signal: AbortSignal
  suffixFailureError?: string
  readAgent: () => TerminalAgent | null
  readLaunchWatch: () => Promise<unknown>
  guardSubmit: (pastedAt: number) => Promise<AgentPromptSubmitGuardResult>
  assertWritable: () => void
  readActivity: () => AgentPromptActivity
  catchUpPermissionIfLagging: (baseline: AgentPromptActivity) => Promise<void> | null
  assertSubmitSafe: (baseline: AgentPromptActivity) => void
  classifyAntigravityComposer: (
    baseline: AgentPromptActivity,
    screen: RuntimeVisibleTerminalState | null
  ) => 'empty' | 'stale' | 'ready'
  rearmRenderGate: () => { wait(): Promise<RuntimeTerminalPromptSubmit['renderWait']> } | null
  writePaste: () => boolean | Promise<boolean>
  writeSubmit: (bytes: string) => boolean | Promise<boolean>
  onSubmitWritten?: () => void
}): Promise<{
  baseline: AgentPromptActivity
  pastedAt: number
  pasteWrites: number
  enteredAt: number
  renderWait: RuntimeTerminalPromptSubmit['renderWait']
  withheldFor: RuntimeTerminalPromptSubmitHold | null
}> {
  let renderGate = args.renderGate
  let pastedAt = args.initialPastedAt
  let pasteWrites = 1
  let renderWait: RuntimeTerminalPromptSubmit['renderWait']

  for (let pasteAttempt = 0, confirmedEmpty = false, refreshedStale = false, skipWait = false; ;) {
    if (!skipWait) {
      if (renderGate) {
        renderWait = await waitForAgentPromptPromise(renderGate.wait(), args.signal)
      } else if (args.composerReady) {
        await waitForAgentPromptDelay(
          AGENT_PROMPT_POST_PASTE_SUBMIT_DELAY_MS + args.pasteIngestMs,
          args.signal
        )
      } else {
        await waitForAgentPromptPromise(args.readLaunchWatch(), args.signal)
        const submitDelayMs = args.prompt
          ? resolveAgentPromptSubmitDelayForAgent(
              args.writeHostPlatform,
              args.prompt,
              args.readAgent()
            )
          : getAgentPromptSubmitDelayMs(args.writeHostPlatform, args.pasteByteLength)
        await waitForAgentPromptDelay(submitDelayMs, args.signal)
      }
    }
    skipWait = false
    const submitGuard = await args.guardSubmit(pastedAt)
    let withheldFor = submitGuard.held
    args.assertWritable()
    let baseline = args.readActivity()
    // A withheld Enter leaves the pasted brief for the caller to report, not a failed send.
    if (withheldFor) {
      return { baseline, pastedAt, pasteWrites, enteredAt: 0, renderWait, withheldFor }
    }
    const submitCatchUp = args.catchUpPermissionIfLagging(baseline)
    if (submitCatchUp) {
      await submitCatchUp
      args.assertWritable()
      baseline = args.readActivity()
    }
    withheldFor = submitGuard.checkNow?.(baseline) ?? null
    if (withheldFor) {
      return { baseline, pastedAt, pasteWrites, enteredAt: 0, renderWait, withheldFor }
    }
    args.assertSubmitSafe(baseline)
    if (pasteAttempt < MAX_ANTIGRAVITY_EMPTY_COMPOSER_REPASTES) {
      const composerState = args.classifyAntigravityComposer(baseline, submitGuard.screen)
      if (composerState === 'stale' && !refreshedStale) {
        refreshedStale = true
        skipWait = true
        continue
      }
      if (composerState === 'empty') {
        // Wait through MIN_SETTLE even after unrelated post-mount output, so a slow paste echo is never doubled.
        const remainingSettleMs = !confirmedEmpty
          ? ANTIGRAVITY_EMPTY_COMPOSER_MIN_SETTLE_MS - (Date.now() - pastedAt)
          : 0
        if (remainingSettleMs > 0) {
          confirmedEmpty = true
          skipWait = true
          await waitForAgentPromptDelay(remainingSettleMs, args.signal)
          continue
        }
        renderGate = args.rearmRenderGate()
        const pasted = args.writePaste()
        if (!(typeof pasted === 'boolean' ? pasted : await pasted)) {
          throw new Error('terminal_not_writable')
        }
        pasteAttempt += 1
        pasteWrites += 1
        pastedAt = Date.now()
        confirmedEmpty = false
        refreshedStale = false
        continue
      }
    }
    const submitted = args.writeSubmit(AGENT_PROMPT_SUBMIT)
    if (!(typeof submitted === 'boolean' ? submitted : await submitted)) {
      throw new Error(args.suffixFailureError ?? 'terminal_not_writable')
    }
    const enteredAt = Date.now()
    args.onSubmitWritten?.()
    return { baseline, pastedAt, pasteWrites, enteredAt, renderWait, withheldFor: null }
  }
}

/** Runs held-prompt resubmit, post-submit verification, and queued acceptance/settlement after bytes landed. */
export async function finalizeAgentPromptAfterWrite(args: {
  handle: string
  ptyId: string
  generation: number
  options: RuntimeAgentPromptWriteOptions
  useSettledWrite: boolean
  reportPartialWrite: boolean
  postWriteSettlement: WriteSettlement | undefined
  writeHostPlatform: NodeJS.Platform
  submitWithPaste: boolean
  activeWrite: { pastePayload: string; pasteByteLength: number; prompt: string | undefined }
  delivery: {
    baseline: AgentPromptActivity
    pastedAt: number
    pasteWrites: number
    enteredAt: number
    renderWait: RuntimeTerminalPromptSubmit['renderWait']
    withheldFor: RuntimeTerminalPromptSubmitHold | null
  }
  observationSignal: AbortSignal | undefined
  readAgent: () => TerminalAgent | null
  readActivity: () => AgentPromptActivity
  assertWritable: () => void
  readCurrentPty: () => RuntimePtyWorktreeRecord | undefined
  getRequestBinding: () => TerminalPromptRequestBinding
  resubmitHeld: (heldBudgetMs: number) => Promise<number>
  registerRequest: () => void
  acceptTurnStart: (evidence: AgentPromptTurnStartEvidence) => boolean
  forgetRequest: () => void
  markTurnStarted: (turnStarted?: boolean) => void
}): Promise<TerminalAgentPromptWriteResult> {
  const { activeWrite, delivery } = args
  const settledWrite = args.useSettledWrite ? { writeSettlement: WRITE_ACCEPTED } : undefined
  let submits: number
  let bytesWritten: number
  let effectTimeoutMs: number
  let settlementAgent: Extract<TerminalAgent, 'antigravity' | 'claude' | 'codex'> | null
  let inputAccepted: RuntimeTerminalPromptDelivery
  try {
    const agent = args.readAgent()
    // Why: the joined write follows the foreground agent but the retry the launch agent, so OMP run in another agent's pane keeps one Enter.
    submits = delivery.withheldFor
      ? 0
      : args.submitWithPaste && agent !== 'omp'
        ? 1
        : 1 +
          (await args.resubmitHeld(
            getAgentPromptHeldSubmitBudgetMs(
              args.writeHostPlatform,
              agent,
              activeWrite.pastePayload
            )
          ))
    bytesWritten = activeWrite.pasteByteLength * delivery.pasteWrites + submits
    effectTimeoutMs = resolveAgentPromptEffectTimeoutMs(args.readAgent())
    if (!args.options.acceptQueued || !args.options.requestId) {
      await verifyAgentPromptSubmission({
        baseline: delivery.baseline,
        readActivity: args.reportPartialWrite
          ? () => {
              args.assertWritable()
              return args.readActivity()
            }
          : args.readActivity,
        timeoutMs: effectTimeoutMs,
        signal: args.observationSignal
      })
      args.markTurnStarted(!delivery.withheldFor && delivery.baseline.status !== 'working')
      return { submits, bytesWritten, ...settledWrite }
    }
    if (args.reportPartialWrite) {
      args.assertWritable()
    }
    const binding = args.getRequestBinding()
    if (
      args.options.expectedIncarnationId !== undefined &&
      (binding.ptyId !== args.ptyId ||
        binding.processIncarnation !== args.options.expectedIncarnationId)
    ) {
      throw new Error('terminal_handle_stale')
    }
    const currentPty = args.readCurrentPty()
    ;({ settlementAgent, inputAccepted } = buildAcceptedAgentPromptDelivery({
      requestId: args.options.requestId,
      foregroundAgent: currentPty?.foregroundAgent,
      launchAgent:
        currentPty?.launchAgent ??
        (currentPty && !isShellInFront(currentPty) ? currentPty.launchCommandAgent : null),
      processIncarnation: binding.processIncarnation,
      generation: args.generation,
      baseline: delivery.baseline,
      submit: delivery.withheldFor
        ? {
            pastedAt: delivery.pastedAt,
            renderWait: delivery.renderWait,
            withheldFor: delivery.withheldFor
          }
        : {
            pastedAt: delivery.pastedAt,
            renderWait: delivery.renderWait,
            enteredAt: delivery.enteredAt
          }
    }))
  } catch (error) {
    if (args.reportPartialWrite) {
      return buildUncertainAgentPromptWriteResult(args.postWriteSettlement)
    }
    throw error
  }
  args.options.onInputAccepted?.({
    handle: args.handle,
    accepted: true,
    bytesWritten,
    ...settledWrite,
    prompt: inputAccepted
  })
  // Without a lifecycle verifier, report accepted input; inability to prove submission must not fail Dispatch.
  if (!settlementAgent || delivery.withheldFor) {
    return { submits, bytesWritten, prompt: inputAccepted, ...settledWrite }
  }
  args.registerRequest()
  const prompt = await settleAcceptedAgentPromptDelivery({
    inputAccepted,
    baseline: delivery.baseline,
    readActivity: args.readActivity,
    acceptTurnStart: args.acceptTurnStart,
    forgetRequest: args.forgetRequest,
    markTurnStarted: () => args.markTurnStarted(true),
    signal: args.observationSignal,
    timeoutMs: args.options.observationTimeoutMs ?? effectTimeoutMs
  })
  return { submits, bytesWritten, prompt, ...settledWrite }
}
