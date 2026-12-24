import {
  getAgentPromptSubmitDelayMs,
  getWindowsInputRecordPasteBurstMs,
  resolveAgentPromptSubmitDelayForAgent
} from '../../../../shared/agent-launch/startup/agent-prompt-injection'
import type { TerminalAgent } from '../../../../shared/agent-status/identity/terminal-agent'
import { iterateTerminalInputChunks } from '../../../../shared/terminal/input/terminal-input'
import type { TerminalInputSource } from './terminal-input-admission'
import type { TerminalInputKind } from '../../../../shared/terminal/input/terminal-input-kind'
import type { TerminalInputEncoding } from '../../../../shared/terminal/input/terminal-binary-input'
import {
  WRITE_ACCEPTED,
  writeRefused,
  writeUnverifiable,
  type WriteSettlement
} from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import type { RuntimePtySettledWriteOptions } from '../lifecycle/runtime-pty-controller-contract'
import { isTerminalSendGuardReasonError } from './terminal-agent-prompt-settlement'

export type RuntimeTerminalWriteOptions = {
  inputSource?: TerminalInputSource
  inputKind: TerminalInputKind
  encoding?: TerminalInputEncoding
  /** Exempts Orca-internal writes whose exact bytes must not be rewritten by plugin hooks. */
  bypassPluginHooks?: true
  signal?: AbortSignal
  /** performance.now() at arrival; bounds a queued frame's endpoint re-attach wait. */
  arrivedAt?: number
  /** Exact live PTY incarnation fence; forbids implicit wake/start and re-verifies before each write. */
  expectedIncarnationId?: string
  /** Report multi-chunk failures after a prefix landed as unverifiable partial_write settlement. */
  reportPartialWrite?: true
  beforeWrite?: (ptyId: string, data?: string) => void | Promise<void>
  /** Re-verified after draining pending held window-move input, before handing bytes to the provider. */
  beforeQueuedWrite?: (ptyId: string, data?: string) => void | Promise<void>
  reserveWrite?: (ptyId: string) => void
  afterWrite?: (ptyId: string) => void | Promise<void>
  suffixFailureError?: string
  requireWriteSettlement?: true
  /** Hold an Enter until a fresh launch's composer is up, refusing the send if it never comes (#34580). */
  waitForLaunchComposer?: true
}

export class RuntimeTerminalWriter {
  constructor(
    private readonly write: (
      ptyId: string,
      data: string,
      inputKind: TerminalInputKind,
      encoding?: TerminalInputEncoding
    ) => boolean,
    private readonly getWriteHostPlatform: (ptyId: string) => NodeJS.Platform = () =>
      process.platform,
    private readonly getAgent: (ptyId: string) => TerminalAgent | null = () => null,
    private readonly writeWithSettlement?: (
      ptyId: string,
      data: string,
      inputKind: TerminalInputKind,
      encoding?: TerminalInputEncoding,
      options?: RuntimePtySettledWriteOptions
    ) => WriteSettlement | Promise<WriteSettlement>,
    private readonly claimIdleShellPrompt: (ptyId: string) => Promise<boolean> = async () => false
  ) {}

  async writeAction(
    ptyId: string,
    action: { text?: string; enter?: boolean; interrupt?: boolean },
    payload: string,
    options: RuntimeTerminalWriteOptions
  ): Promise<WriteSettlement | undefined> {
    let acknowledgedPrefix = false
    const guardedOptions =
      options.requireWriteSettlement || options.reportPartialWrite
        ? {
            ...options,
            afterWrite: async (id: string): Promise<void> => {
              acknowledgedPrefix = true
              await options.afterWrite?.(id)
            }
          }
        : options
    try {
      const settlement = await this.writeActionWithinLimit(ptyId, action, payload, guardedOptions)
      if (
        acknowledgedPrefix &&
        settlement &&
        (settlement.outcome === 'refused' ||
          (settlement.outcome === 'unverifiable' && !settlement.bytesHandedToTransport))
      ) {
        return writeUnverifiable('partial_write', true)
      }
      return settlement
    } catch (error) {
      if (acknowledgedPrefix) {
        return writeUnverifiable('partial_write', true)
      }
      throw error
    }
  }

  private async writeActionWithinLimit(
    ptyId: string,
    action: { text?: string; enter?: boolean; interrupt?: boolean },
    payload: string,
    options: RuntimeTerminalWriteOptions
  ): Promise<WriteSettlement | undefined> {
    // RPC/mobile text may be paste-sized; chunk for PTY/ConPTY without merging the suffix.
    const text = typeof action.text === 'string' ? action.text : ''
    const hasSuffix = action.enter || action.interrupt
    if (text) {
      const settlement = await this.writeChunks(ptyId, text, options)
      if (settlement && settlement.outcome !== 'accepted') {
        return settlement
      }
    }
    if (hasSuffix) {
      const suffix = (action.enter ? '\r' : '') + (action.interrupt ? '\x03' : '')
      const claimStartedAt = performance.now()
      // A shell at its prompt reads one line as typed; agent TUIs need the paste to settle.
      if (text && !(isSingleLine(text) && (await this.claimIdleShellPrompt(ptyId)))) {
        const platform = this.getWriteHostPlatform(ptyId)
        const agent = this.getAgent(ptyId)
        const ingestDelayMs = action.enter
          ? resolveAgentPromptSubmitDelayForAgent(platform, text, agent)
          : getAgentPromptSubmitDelayMs(platform, Buffer.byteLength(text, 'utf8'))
        // Enter must wait for host ingestion; a flat 500ms cannot cover 16MB.
        // Windows Codex also reads typed text one key event at a time and keeps a mid-burst Enter
        // as a newline, so add that burst, capped so the send still answers inside a phone's RPC timeout.
        const delayMs = Math.max(
          ingestDelayMs,
          Math.min(
            ingestDelayMs + getWindowsInputRecordPasteBurstMs(platform, agent, text),
            MAX_KEY_EVENT_BURST_SUBMIT_DELAY_MS
          )
        )
        // A failed idle proof already spent part of that wait, so a send is never slower than before.
        await waitForTerminalWriteDelay(
          Math.max(0, delayMs - (performance.now() - claimStartedAt)),
          options.signal
        )
      } else if (options.signal?.aborted) {
        // Match the settle path: a send cancelled during the idle proof must not submit.
        throw new Error('request_aborted')
      }
      try {
        await options.beforeWrite?.(ptyId, suffix)
      } catch (error) {
        if (options.suffixFailureError) {
          throw new Error(options.suffixFailureError)
        }
        throw error
      }
      options.reserveWrite?.(ptyId)
      const settlement = await this.writeInput(ptyId, suffix, options)
      if (settlement && settlement.outcome !== 'accepted') {
        return settlement
      }
      await options.afterWrite?.(ptyId)
      return settlement
    }
    if (text) {
      return options.requireWriteSettlement ? WRITE_ACCEPTED : undefined
    }
    await options.beforeWrite?.(ptyId, payload)
    options.reserveWrite?.(ptyId)
    const settlement = await this.writeInput(ptyId, payload, options)
    if (settlement && settlement.outcome !== 'accepted') {
      return settlement
    }
    await options.afterWrite?.(ptyId)
    return settlement
  }

  async writeChunks(
    ptyId: string,
    text: string,
    options: RuntimeTerminalWriteOptions
  ): Promise<WriteSettlement | undefined> {
    const chunks = iterateTerminalInputChunks(text)
    let chunk = chunks.next()
    while (!chunk.done) {
      await options.beforeWrite?.(ptyId, chunk.value)
      options.reserveWrite?.(ptyId)
      const settlement = await this.writeInput(ptyId, chunk.value, options)
      if (settlement && settlement.outcome !== 'accepted') {
        return settlement
      }
      await options.afterWrite?.(ptyId)
      chunk = chunks.next()
      if (!chunk.done) {
        await yieldBetweenTerminalInputChunks()
      }
    }
    return options.requireWriteSettlement ? WRITE_ACCEPTED : undefined
  }

  private async writeInput(
    ptyId: string,
    data: string,
    options: RuntimeTerminalWriteOptions
  ): Promise<WriteSettlement | undefined> {
    const encoding = options.encoding === 'latin1' ? 'latin1' : undefined
    if (!options.requireWriteSettlement) {
      const accepted = encoding
        ? this.write(ptyId, data, options.inputKind, encoding)
        : this.write(ptyId, data, options.inputKind)
      if (!accepted) {
        throw new Error(options.suffixFailureError ?? 'terminal_not_writable')
      }
      return undefined
    }
    if (!this.writeWithSettlement) {
      return writeRefused('provider_cannot_settle')
    }
    const queuedRefusal: { current: { error: unknown } | null } = { current: null }
    const settledOptions: RuntimePtySettledWriteOptions | undefined = options.beforeQueuedWrite
      ? {
          beforeQueuedWrite: async (): Promise<void> => {
            try {
              await options.beforeQueuedWrite!(ptyId, data)
            } catch (error) {
              queuedRefusal.current = { error }
              throw error
            }
          }
        }
      : undefined
    try {
      const settlement = await this.writeWithSettlement(
        ptyId,
        data,
        options.inputKind,
        encoding,
        settledOptions
      )
      const refusal = queuedRefusal.current
      if (
        refusal !== null &&
        settlement.outcome === 'refused' &&
        isTerminalSendGuardReasonError(refusal.error)
      ) {
        throw refusal.error
      }
      return settlement
    } catch (error) {
      const refusal = queuedRefusal.current
      if (refusal !== null && error === refusal.error) {
        throw error
      }
      return writeUnverifiable('provider_threw_after_handoff', true)
    }
  }
}

// Why 20 s: a phone's terminal.send times out at 30 s and a lost reply is unknown delivery, so the
// held Enter leaves room for the launch-composer wait and relay latency.
const MAX_KEY_EVENT_BURST_SUBMIT_DELAY_MS = 20_000

function isSingleLine(text: string): boolean {
  return !text.includes('\n') && !text.includes('\r')
}

function yieldBetweenTerminalInputChunks(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

async function waitForTerminalWriteDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    return
  }
  if (signal.aborted) {
    throw new Error('request_aborted')
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('request_aborted'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
    }
  })
}
