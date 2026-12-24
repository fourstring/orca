import {
  agentPromptObservationSignal,
  assertAgentPromptRequestActive,
  createAgentPromptSignals,
  waitForAgentPromptPromise
} from './agent-prompt-signals'
import {
  deliverPastedAgentPromptSubmit,
  finalizeAgentPromptAfterWrite
} from './agent-prompt-submit-delivery'
import { assertTerminalInputAdmitted } from './terminal-input-admission'
import type { RuntimeAgentPromptWriteOptions } from './agent-prompt-write-options'

import {
  AGENT_PROMPT_SUBMIT,
  agentPromptSubmitJoinsPasteFrame
} from '../../../../shared/agent-launch/startup/agent-prompt-injection'

import type { AgentPromptWaitTextCache } from './agent-prompt-submission-verification'
import type { WriteSettlement } from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import {
  buildUncertainAgentPromptWriteResult,
  createAgentPromptDeliverWriters,
  writeInitialSettledAgentPromptBytes,
  type TerminalAgentPromptWriteResult
} from './terminal-agent-prompt-settlement'
import { OrcaRuntimeWithAgentPromptWriteGuards } from './terminal-agent-prompt-guards'
import type { OrcaRuntimeWithCreateAgentPromptRenderGate } from './terminal-agent-prompt-render'
import {
  prepareWindowsAntigravityPromptWrite,
  type ResolvedTerminalAgentPromptWrite
} from './windows-antigravity-prompt-file'

export abstract class OrcaRuntimeWithWriteTerminalAgentPrompt extends OrcaRuntimeWithAgentPromptWriteGuards {
  protected abstract createAgentPromptRenderGate(
    ...args: Parameters<OrcaRuntimeWithCreateAgentPromptRenderGate['createAgentPromptRenderGate']>
  ): ReturnType<OrcaRuntimeWithCreateAgentPromptRenderGate['createAgentPromptRenderGate']>

  protected async writeTerminalAgentPrompt(
    handle: string,
    ptyId: string,
    generation: number,
    pastePayload: string,
    options: RuntimeAgentPromptWriteOptions
  ): Promise<TerminalAgentPromptWriteResult> {
    const observationSignal = agentPromptObservationSignal(options)
    assertAgentPromptRequestActive(observationSignal)
    this.assertAgentPromptGeneration(ptyId, generation)
    const lifecycleSignal = this.getPtyLifecycleSignal(ptyId)
    const { deliverySignal, admissionSignal } = createAgentPromptSignals(
      observationSignal,
      options.signal,
      lifecycleSignal
    )
    const incarnationId = this.ptysById.get(ptyId)?.incarnationId
    const permission = await this.createAgentPromptPermissionGuard(
      handle,
      ptyId,
      admissionSignal,
      options.onPermission
    )
    const permissionBaseline = permission.baseline
    const writeHostPlatform = this.getPtyWriteHostPlatform(ptyId)
    const pty = this.ptysById.get(ptyId)
    // OMP needs paste and submit in one write; the foreground consumer wins, with launchAgent only a startup fallback.
    const submitWithPaste = agentPromptSubmitJoinsPasteFrame(
      pty?.foregroundAgent ?? pty?.launchAgent
    )
    const waitTextCache: AgentPromptWaitTextCache = {}
    const preSubmitBaseline = submitWithPaste
      ? this.getAgentPromptActivity(handle, ptyId, waitTextCache)
      : undefined
    const { assertWritable, beforeWrite } = this.createAgentPromptWritabilityGuard(
      handle,
      ptyId,
      generation,
      incarnationId,
      options
    )
    let delivery!: Awaited<ReturnType<typeof deliverPastedAgentPromptSubmit>>
    let activeWrite: ResolvedTerminalAgentPromptWrite
    let stagedFilePath: string | null = null
    let renderGate: ReturnType<
      OrcaRuntimeWithCreateAgentPromptRenderGate['createAgentPromptRenderGate']
    > = null
    const useSettledWrite =
      options.requireWriteSettlement === true || options.expectedIncarnationId !== undefined
    const reportPartialWrite =
      options.reportPartialWrite === true || options.expectedIncarnationId !== undefined
    let bytesMayHaveBeenWritten = false
    let postWriteSettlement: WriteSettlement | undefined
    const ensurePermissionSafe = (): Promise<void> | null => {
      assertWritable(admissionSignal)
      const catchUp = permission.checkSafe()
      return catchUp
        ? catchUp.then(() => {
            assertWritable(admissionSignal)
            permission.assertSafe()
          })
        : null
    }
    const createArmedRenderGate = () => {
      renderGate?.dispose()
      const next = options.composerReady
        ? null
        : this.createAgentPromptRenderGate(ptyId, activeWrite.pasteIngestMs, activeWrite.prompt)
      next?.arm()
      return next
    }
    const readActivity = () => this.getAgentPromptActivity(handle, ptyId, waitTextCache)
    const assertAdmitted = () => assertTerminalInputAdmitted(this, ptyId, options.inputSource)
    const discardStaged = () => {
      if (stagedFilePath) {
        void this.windowsAntigravityPromptFiles.discardFile(stagedFilePath)
      }
    }
    try {
      await beforeWrite(admissionSignal)
      const prepSafe = ensurePermissionSafe()
      if (prepSafe) {
        await prepSafe
      }
      activeWrite = await waitForAgentPromptPromise(
        prepareWindowsAntigravityPromptWrite({
          platform: writeHostPlatform,
          pty: this.ptysById.get(ptyId),
          pastePayload,
          prompt: options.promptForSchedule,
          inputKind: options.inputKind,
          signal: admissionSignal
        }),
        admissionSignal
      )
      stagedFilePath = activeWrite.filePath
      const pasteSafe = ensurePermissionSafe()
      if (pasteSafe) {
        await pasteSafe
      }
      // Build renderGate after prompt rewrite so it waits on the actual written bytes and prompt text.
      renderGate = createArmedRenderGate()
      const initialWrite = submitWithPaste
        ? activeWrite.pastePayload + AGENT_PROMPT_SUBMIT
        : activeWrite.pastePayload
      assertAdmitted()
      if (useSettledWrite) {
        const refused = await writeInitialSettledAgentPromptBytes({
          controller: this.ptyController,
          ptyId,
          data: initialWrite,
          inputKind: options.inputKind,
          onDiscard: discardStaged,
          isLifecycleAborted: () => lifecycleSignal.aborted,
          beforeQueuedWrite: async () => {
            await beforeWrite(admissionSignal)
            await ensurePermissionSafe()
            assertAdmitted()
            assertWritable(admissionSignal)
          }
        })
        if (refused) {
          return refused
        }
      } else if (!this.ptyController?.write(ptyId, initialWrite, options.inputKind)) {
        throw new Error('terminal_not_writable')
      }
      bytesMayHaveBeenWritten = true
      const initialPastedAt = Date.now()
      this.windowsAntigravityPromptFiles.track(ptyId, stagedFilePath)
      if (submitWithPaste) {
        options.onSubmitWritten?.()
        assertWritable(deliverySignal)
        delivery = {
          baseline: preSubmitBaseline ?? readActivity(),
          pastedAt: initialPastedAt,
          pasteWrites: 1,
          enteredAt: initialPastedAt,
          renderWait: undefined,
          withheldFor: null
        }
      } else {
        const lastWrite = (): Promise<void> =>
          beforeWrite(deliverySignal).catch((error: unknown) => {
            throw options.suffixFailureError ? new Error(options.suffixFailureError) : error
          })
        const { writePaste, writeSubmit } = createAgentPromptDeliverWriters({
          controller: this.ptyController,
          ptyId,
          pastePayload: activeWrite.pastePayload,
          inputKind: options.inputKind,
          useSettledWrite,
          assertPasteAdmitted: assertAdmitted,
          lastWrite,
          assertWritable: () => assertWritable(deliverySignal),
          assertSubmitSafe: () => permission.assertSubmitSafe(readActivity()),
          onFailedSettlement: (s) => void (postWriteSettlement = s)
        })
        delivery = await deliverPastedAgentPromptSubmit({
          initialPastedAt,
          renderGate,
          composerReady: options.composerReady,
          pasteIngestMs: activeWrite.pasteIngestMs,
          pasteByteLength: activeWrite.pasteByteLength,
          prompt: activeWrite.prompt,
          writeHostPlatform,
          signal: deliverySignal,
          suffixFailureError: options.suffixFailureError,
          readAgent: () => this.getPtyAgent(ptyId),
          readLaunchWatch: () =>
            this.launchComposerReadyByPtyId.get(ptyId) ?? Promise.resolve(true),
          guardSubmit: (currentPastedAt) =>
            this.guardAgentPromptSubmit(
              handle,
              ptyId,
              { ...options, promptForSchedule: activeWrite.prompt },
              {
                permissionBaseline,
                pastedAt: currentPastedAt,
                signal: deliverySignal,
                beforeWrite: lastWrite
              }
            ),
          assertWritable: () => assertWritable(deliverySignal),
          readActivity,
          catchUpPermissionIfLagging: (current) =>
            permission.catchUpIfLagging(current, deliverySignal, waitTextCache),
          assertSubmitSafe: (current) => permission.assertSubmitSafe(current),
          classifyAntigravityComposer: (current, screen) =>
            this.classifyAntigravityComposerBeforeSubmit(
              ptyId,
              options,
              permissionBaseline,
              current,
              screen
            ),
          rearmRenderGate: () => {
            renderGate = createArmedRenderGate()
            return renderGate
          },
          writePaste,
          writeSubmit,
          onSubmitWritten: options.onSubmitWritten
        })
      }
    } catch (error) {
      if (!bytesMayHaveBeenWritten || lifecycleSignal.aborted) {
        discardStaged()
      }
      if (reportPartialWrite && bytesMayHaveBeenWritten) {
        return buildUncertainAgentPromptWriteResult(postWriteSettlement)
      }
      this.assertAgentPromptGeneration(ptyId, generation)
      throw error
    } finally {
      renderGate?.dispose()
    }
    const { baseline } = delivery
    const reqId = options.requestId!
    const wSeq = baseline.workingSequence
    const expStart = baseline.explicitWorkingStartedAt
    return finalizeAgentPromptAfterWrite({
      handle,
      ptyId,
      generation,
      options,
      useSettledWrite,
      reportPartialWrite,
      postWriteSettlement,
      writeHostPlatform,
      submitWithPaste,
      activeWrite,
      delivery,
      observationSignal,
      readAgent: () => this.getPtyAgent(ptyId),
      readActivity,
      assertWritable: () => assertWritable(admissionSignal),
      readCurrentPty: () => this.ptysById.get(ptyId),
      getRequestBinding: () => this.getTerminalPromptRequestBinding(handle),
      resubmitHeld: (heldBudgetMs) =>
        this.resubmitHeldAgentPromptForSend(
          ptyId,
          generation,
          { ...options, signal: admissionSignal, beforeWrite: () => beforeWrite(admissionSignal) },
          {
            baseline,
            readActivity,
            assertWritable: () => assertWritable(admissionSignal),
            prompt: activeWrite.prompt,
            heldBudgetMs
          }
        ),
      registerRequest: () =>
        this.registerAgentPromptRequest(ptyId, generation, reqId, wSeq, expStart),
      acceptTurnStart: (ev) =>
        this.acceptAgentPromptTurnStart(ptyId, generation, reqId, wSeq, expStart, ev),
      forgetRequest: () => this.forgetAgentPromptRequest(ptyId, generation, reqId),
      markTurnStarted: (ok) =>
        this.windowsAntigravityPromptFiles.markTurnStarted(stagedFilePath, ok)
    })
  }
}
