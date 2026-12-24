import { agentPromptObservationSignal } from './agent-prompt-signals'
import type { RuntimeTerminalWriteOptions } from './runtime-terminal-writer'
import type { WriteSettlement } from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import type { RuntimeLeafRecord } from '../records/runtime-terminal-state-records'
import type { RuntimeTerminalSend } from '../../../../shared/terminal/runtime/runtime-terminal-send-contract'
import {
  toRuntimeTerminalPromptSend,
  type TerminalAgentPromptWriteResult
} from './terminal-agent-prompt-settlement'
import { assertTerminalInputAdmitted } from './terminal-input-admission'
import { OrcaRuntimeWithRecoverTerminalPane } from '../recovery/recover-terminal-pane'
import { PROVEN_ABSENT_LEAF_PTY_TTL_MS } from './proven-absent-leaf-pty'
import { pruneExpiredProvenAbsentLeafPtyVerdicts } from './proven-absent-leaf-pty-verdicts'
import type { RuntimeAgentPromptWriteOptions } from './agent-prompt-write-options'
import type { TerminalHandleRecord } from '../identity/terminal-handle-records'
import {
  assertTerminalInputWithinLimitWithYield,
  buildTerminalSendPayload
} from './terminal-send-payload'
import * as incarnationGuard from './terminal-incarnation-guard'

export abstract class OrcaRuntimeWithControllerKnowsPtyIsLive extends OrcaRuntimeWithRecoverTerminalPane {
  assertExactLiveTerminalIncarnation(
    handle: string,
    expectedIncarnationId: string,
    options?: incarnationGuard.TerminalIncarnationGuardOptions
  ): string {
    const leafAt = (t: string, l: string) => this.leaves.get(this.getLeafKey(t, l))
    return incarnationGuard.verifyExactLiveTerminalIncarnation(
      {
        isSlept: (h) => Boolean(this.sleptAgentHandle(h)),
        getLivePty: (h) => this.getLivePtyForHandle(h),
        getLiveLeaf: (h) => this.getLiveLeafForHandle(h),
        getLeaf: leafAt,
        getPty: (id) => this.ptysById.get(id),
        paneOfPty: (pty) => this.paneOfPty(pty),
        isStopRequested: (id) => this.isPtyStopRequested(id),
        surfaceTopology: {
          graphSequence: this.graphSequence,
          ptyIdHoldingPane: (t, l) => leafAt(t, l)?.ptyId
        }
      },
      handle,
      expectedIncarnationId,
      options
    )
  }

  protected abstract writeTerminalAction(
    ptyId: string,
    action: { text?: string; enter?: boolean; interrupt?: boolean },
    payload: string,
    options: RuntimeTerminalWriteOptions
  ): Promise<WriteSettlement | undefined>
  protected abstract getLiveLeafForHandle(handle: string): {
    record: TerminalHandleRecord
    leaf: RuntimeLeafRecord
  }
  protected abstract serializeAgentPromptSubmission<T>(
    ptyId: string,
    generation: number,
    signal: AbortSignal | undefined,
    submit: () => Promise<T>
  ): Promise<T>
  protected abstract assertAgentPromptGeneration(ptyId: string, expected: number): void
  protected abstract writeTerminalAgentPrompt(
    handle: string,
    ptyId: string,
    generation: number,
    pastePayload: string,
    options: RuntimeAgentPromptWriteOptions
  ): Promise<TerminalAgentPromptWriteResult>
  /** The opt-in path (`onPermission: 'wait'`, `expectedBinding`), pinned to `ptyId`. */
  protected abstract submitTerminalAgentPrompt(
    handle: string,
    ptyId: string,
    prompt: string,
    payload: string,
    options: RuntimeAgentPromptWriteOptions
  ): Promise<RuntimeTerminalSend>

  private lastProvenAbsentLeafPtyVerdictPruneAt: number | undefined

  private pruneExpiredLeafPtyVerdicts(now: number): void {
    const lastPruneAt = this.lastProvenAbsentLeafPtyVerdictPruneAt
    // Per-key expiry stays exact; throttle whole-cache scans on the keystroke path.
    if (
      lastPruneAt !== undefined &&
      now >= lastPruneAt &&
      now - lastPruneAt < PROVEN_ABSENT_LEAF_PTY_TTL_MS
    ) {
      return
    }
    this.lastProvenAbsentLeafPtyVerdictPruneAt = now
    pruneExpiredProvenAbsentLeafPtyVerdicts(
      this.provenAbsentLeafPtyVerdicts,
      now,
      PROVEN_ABSENT_LEAF_PTY_TTL_MS
    )
  }

  protected controllerKnowsPtyIsLive(ptyId: string): boolean {
    try {
      return this.ptyController?.hasPty?.(ptyId) === true
    } catch {
      // Why: liveness lookup failures are doubt; doubt never gates a write.
      return false
    }
  }

  /** True only on controller-proven absence; live, unknown, and probe errors all answer false. */
  protected isLeafPtyProvenAbsent(ptyId: string): Promise<boolean> {
    this.pruneExpiredLeafPtyVerdicts(Date.now())
    // Controller hasPty supersedes cached absence; graph-mirrored records can describe a prior process under the same id.
    if (this.controllerKnowsPtyIsLive(ptyId)) {
      this.provenAbsentLeafPtyVerdicts.delete(ptyId)
      return Promise.resolve(false)
    }
    const verdictAt = this.provenAbsentLeafPtyVerdicts.get(ptyId)
    if (verdictAt !== undefined) {
      if (Date.now() - verdictAt < PROVEN_ABSENT_LEAF_PTY_TTL_MS) {
        return Promise.resolve(true)
      }
      this.provenAbsentLeafPtyVerdicts.delete(ptyId)
    }
    const probeLiveness = this.ptyController?.probePtyLiveness?.bind(this.ptyController)
    if (!probeLiveness) {
      return Promise.resolve(false)
    }
    const inFlight = this.leafPtyAbsenceProbes.get(ptyId)
    if (inFlight) {
      return inFlight
    }
    const probe = (async () => {
      try {
        if ((await probeLiveness(ptyId)) !== false) {
          return false
        }
        const now = Date.now()
        this.pruneExpiredLeafPtyVerdicts(now)
        this.provenAbsentLeafPtyVerdicts.set(ptyId, now)
        return true
      } catch {
        // Why: a failed probe is unknown, and unknown never rejects a write.
        return false
      } finally {
        this.leafPtyAbsenceProbes.delete(ptyId)
      }
    })()
    this.leafPtyAbsenceProbes.set(ptyId, probe)
    return probe
  }

  /** The PTY a handle names right now, read without resolving or refusing the handle. */
  private handlePtyId(handle: string): string | undefined {
    return (
      this.getLivePtyForHandle(handle)?.pty.ptyId ?? this.handles.get(handle)?.ptyId ?? undefined
    )
  }

  private writableIncarnationCheck(
    handle: string,
    expected: string
  ): (expectedPtyId?: string) => string {
    return (expectedPtyId) =>
      this.assertExactLiveTerminalIncarnation(handle, expected, {
        expectedPtyId,
        requireWritable: true
      })
  }

  private resolveUnfencedWritableTarget(handle: string): {
    ptyId: string
    checkLeafAbsence: boolean
  } {
    const pty = this.getLivePtyForHandle(handle)
    if (pty) {
      if (!pty.pty.connected) {
        throw new Error('terminal_not_writable')
      }
      return { ptyId: pty.pty.ptyId, checkLeafAbsence: false }
    }
    const { leaf } = this.getLiveLeafForHandle(handle)
    if (!leaf.writable || !leaf.ptyId) {
      throw new Error('terminal_not_writable')
    }
    return { ptyId: leaf.ptyId, checkLeafAbsence: true }
  }

  /** sendTerminal once plugin hooks decided (terminal-plugin-hooked-input.ts). */
  protected async sendTerminalAfterPluginHooks(
    handle: string,
    action: { text?: string; enter?: boolean; interrupt?: boolean },
    options: RuntimeTerminalWriteOptions
  ): Promise<RuntimeTerminalSend> {
    if (options.expectedIncarnationId !== undefined) {
      return incarnationGuard.sendFencedTerminalAfterPluginHooks({
        handle,
        action,
        options,
        assertTarget: this.writableIncarnationCheck(handle, options.expectedIncarnationId),
        assertInputAdmitted: (id) => assertTerminalInputAdmitted(this, id, options.inputSource),
        waitForReattach: (id, opts) => this.waitForPtyEndpointReattach(id, opts),
        admitsSubmit: (id, act, opts) => this.launchComposerAdmitsSubmit(id, act, opts),
        writeAction: (id, act, body, opts) => this.writeTerminalAction(id, act, body, opts),
        getWriteHostPlatform: (id) => this.getPtyWriteHostPlatform(id)
      })
    }
    // An idle agent ignores a bare interrupt; a slept one is not woken for it, nor for a terminal's
    // query reply, which answers the stopped process and is refused as on a disconnected pane.
    const queryReply = options.inputKind === 'query-reply'
    if ((queryReply || (!action.text && !action.enter)) && this.sleptAgentHandle(handle)) {
      return { handle, accepted: !queryReply, bytesWritten: 0 }
    }
    // A slept agent wakes first; with the switch, a saved pane main holds with no terminal starts first (once, shared).
    const starting = this.startRestoredHandlePane(handle, { signal: options.signal })
    if (starting) {
      const target = await starting
      return { ...(await this.sendTerminalAfterPluginHooks(target, action, options)), handle }
    }
    // Before resolving the target: a terminal closed or replaced during the wait is then refused, not written.
    await this.waitForPtyEndpointReattach(this.handlePtyId(handle), options)
    const { ptyId, checkLeafAbsence } = this.resolveUnfencedWritableTarget(handle)
    const payload = buildTerminalSendPayload(action)
    if (payload === null) {
      throw new Error('invalid_terminal_send')
    }
    await assertTerminalInputWithinLimitWithYield(action.text)
    // Graph writability can be stale and unknown-id writes no-op; refuse only controller-proven absence, permitting unknown restored-daemon liveness.
    if (checkLeafAbsence && (await this.isLeafPtyProvenAbsent(ptyId))) {
      throw new Error('terminal_not_writable')
    }
    if (!(await this.launchComposerAdmitsSubmit(ptyId, action, options))) {
      return { handle, accepted: false, bytesWritten: 0 }
    }

    const writeSettlement = await this.writeTerminalAction(ptyId, action, payload, options)
    return incarnationGuard.buildRuntimeTerminalSendResult(
      handle,
      payload,
      options.encoding,
      this.getPtyWriteHostPlatform(ptyId),
      writeSettlement
    )
  }

  private async launchComposerAdmitsSubmit(
    ptyId: string,
    action: { enter?: boolean },
    options: RuntimeTerminalWriteOptions
  ): Promise<boolean> {
    if (!(options.waitForLaunchComposer && action.enter)) {
      return true
    }
    const generation = this.getPtyLifecycleGeneration(ptyId)
    return (
      // No pending watch: not a fresh launch, or its watch already settled.
      ((await this.launchComposerReadyByPtyId.get(ptyId)) ?? true) &&
      // A held send must not land in a replacement process or outlive its cancelled request.
      this.getPtyLifecycleGeneration(ptyId) === generation &&
      options.signal?.aborted !== true
    )
  }

  /** sendTerminalAgentPrompt once plugin hooks decided. */
  protected async sendAgentPromptAfterPluginHooks(
    handle: string,
    prompt: string,
    options: RuntimeAgentPromptWriteOptions
  ): Promise<RuntimeTerminalSend> {
    // Why the consuming agent: the foreground process reads the bytes; launchAgent covers startup.
    const payloadFor = (ptyId: string): string =>
      incarnationGuard.buildAgentPromptPayloadForPty(prompt, options, this.ptysById.get(ptyId))
    // A slept agent wakes first; with the switch, a saved pane main holds with no terminal starts first (once, shared).
    const signal = agentPromptObservationSignal(options)
    if (options.expectedIncarnationId !== undefined) {
      return incarnationGuard.sendFencedAgentPromptAfterPluginHooks({
        handle,
        prompt,
        signal,
        options,
        optsIn: incarnationGuard.agentPromptWriteOptsIn(options),
        payloadFor,
        assertTarget: this.writableIncarnationCheck(handle, options.expectedIncarnationId),
        waitForReattach: (id, opts) => this.waitForPtyEndpointReattach(id, opts),
        getGeneration: (id) => this.getPtyLifecycleGeneration(id),
        assertGeneration: (id, gen) => this.assertAgentPromptGeneration(id, gen),
        submitOptIn: (id, body, opts) =>
          this.submitTerminalAgentPrompt(handle, id, prompt, body, opts),
        serialize: (id, gen, sig, run) => this.serializeAgentPromptSubmission(id, gen, sig, run),
        writePrompt: (id, gen, body, opts) =>
          this.writeTerminalAgentPrompt(handle, id, gen, body, opts)
      })
    }
    const starting = this.startRestoredHandlePane(handle, { signal })
    if (starting) {
      const target = await starting
      return { ...(await this.sendAgentPromptAfterPluginHooks(target, prompt, options)), handle }
    }
    await this.waitForPtyEndpointReattach(this.handlePtyId(handle), { signal })
    const { ptyId, checkLeafAbsence } = this.resolveUnfencedWritableTarget(handle)
    const payload = payloadFor(ptyId)
    await assertTerminalInputWithinLimitWithYield(payload)
    // Use the same absence gate as sendTerminal; unknown liveness still permits the prompt.
    if (checkLeafAbsence && (await this.isLeafPtyProvenAbsent(ptyId))) {
      throw new Error('terminal_not_writable')
    }
    if (incarnationGuard.agentPromptWriteOptsIn(options)) {
      return await this.submitTerminalAgentPrompt(handle, ptyId, prompt, payload, options)
    }
    const generation = this.getPtyLifecycleGeneration(ptyId)
    const delivery = await this.serializeAgentPromptSubmission(
      ptyId,
      generation,
      signal,
      async () => {
        this.assertLiveTerminalHandleTargetsPty(handle, ptyId)
        this.assertAgentPromptGeneration(ptyId, generation)
        return await this.writeTerminalAgentPrompt(handle, ptyId, generation, payload, {
          ...options,
          promptForSchedule: prompt
        })
      }
    )
    return toRuntimeTerminalPromptSend(handle, delivery)
  }
}
