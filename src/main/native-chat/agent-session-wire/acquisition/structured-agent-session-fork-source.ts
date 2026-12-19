import { agentSessionRecordShownName } from '../../../runtime/agent-session/records/agent-session-record-shown-name'
import { isInheritedAgentSessionItem } from '../../../../shared/agent-session/lifecycle/records/agent-session-fork'
import { activeProviderContext } from '../../../../shared/agent-session/conversation-context/agent-session-provider-context'
import * as sessionRecord from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentId } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import * as wireRefusals from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { isAgentSessionForkSourceAdmissionRefusal } from '../../../../shared/agent-session/failures/agent-session-definitive-refusal'
import * as failureCopy from '../../../../shared/agent-session/failures/agent-session-failure-copy'
import * as copyErr from '../../conversation-adoption/agent-conversation-copy-error'
import { acpAgentName } from '../../../acp/session/acp-structured-agent-definitions'
import * as acpForkSupport from '../../../acp/capabilities/acp-fork-support'
import { structuredAgentRuntimeMetadata } from '../../../runtime/agent-session/installation/structured-agent-runtime-metadata'
import type { AgentSessionCapabilities } from '../../../../shared/agent-session/capabilities/agent-session-capabilities'
import type { StructuredAgentSessionHost } from '../host/structured-agent-session-host'
import type { AgentSessionAttachParams } from './structured-agent-session-attach'
import { importedAgentSessionForkTipSettled } from './imported-agent-session-fork-tip'
import * as forkBoundary from './structured-agent-session-fork-boundary'
import { nativeForkCopyReaches } from './structured-agent-session-native-fork-reach'

export type StructuredAgentSessionForkHost = Pick<StructuredAgentSessionHost, 'forkBoundary'> & {
  deps: Pick<StructuredAgentSessionHost['deps'], 'resolveWorkspacePath' | 'resolveLaunchEnv'> & {
    store: Pick<
      StructuredAgentSessionHost['deps']['store'],
      'selectWritableRecord' | 'requireWritableRecord' | 'getRecord' | 'admittedSendCount'
    >
    agents: {
      capabilities: (
        agent: string
      ) => Pick<AgentSessionCapabilities, 'fork' | 'portableFork'> | null | undefined
    }
    adapter: Pick<StructuredAgentSessionHost['deps']['adapter'], 'copyConversation'>
  }
}

export type StructuredAgentSessionForkInput<H = StructuredAgentSessionHost> = {
  host: H
  sessionId: string
  throughItemId: string
  agent: StructuredAgentId
  location: sessionRecord.AgentSessionExecutionLocation
  envelope: AgentSessionAttachParams['envelope']
}

/** This catch ends before native copying begins; only authored admission failures prove no copy. */
export async function admitStructuredAgentSessionFork(
  input: StructuredAgentSessionForkInput<StructuredAgentSessionForkHost>
) {
  try {
    return await resolveForkSource(input)
  } catch (error) {
    if (
      wireRefusals.isAgentSessionRefusalError(error) &&
      error.cause instanceof copyErr.AgentConversationCopyError &&
      isAgentSessionForkSourceAdmissionRefusal(error.refusal)
    ) {
      error.refusal.createAttemptRefusedBeforeCommit = true
    }
    throw error
  }
}

async function resolveForkSource(
  input: StructuredAgentSessionForkInput<StructuredAgentSessionForkHost>
) {
  const { host } = input
  const { store } = host.deps
  let original = false
  for (;;) {
    const name = acpAgentName(input.agent)
    const noContextMessage = `${name} has no confirmed saved context to copy. Finish the rewind or send a message, then try again.`
    if (store.selectWritableRecord(input.sessionId).kind === 'missing') {
      throw copyErr.agentConversationCopyRefusal(
        'agent_session_identity_required',
        { reason: 'recordMissing' },
        original
          ? failureCopy.AGENT_SESSION_FAILURE_COPY.forkOriginalMissing.replace('{{agent}}', name)
          : `${name} could not find the source chat. Open the chat again, then try again.`
      )
    }
    const record = store.requireWritableRecord(input.sessionId)
    const metadata = structuredAgentRuntimeMetadata(input.agent)
    const declared = host.deps.agents.capabilities(input.agent)
    let capability =
      declared?.fork === 'checkpoint' && acpForkSupport.isAcpCheckpointForkUnsupported(input.agent)
        ? 'tip'
        : declared?.fork
    const { head, pendingClear } = activeProviderContext(record)
    const fail = (
      message: string | wireRefusals.AgentSessionRefusalError,
      reason:
        | 'conversationCleared'
        | 'rewindUnconfirmed'
        | 'turnActive'
        | 'savedConversationMissing'
        | 'providerRejected'
        | 'launchFolderMissing' = 'savedConversationMissing'
    ): never => {
      const refusal =
        typeof message === 'string'
          ? copyErr.agentConversationCopyRefusal(
              'agent_session_operation_invalid',
              { reason },
              message
            )
          : message
      const failureReason = refusal.refusal.details?.reason
      if (original && !(refusal.cause instanceof copyErr.AgentConversationCopyStartError)) {
        const piece =
          failureReason === 'savedConversationMissing'
            ? 'forkOriginalMissing'
            : failureReason === 'turnActive'
              ? 'forkOriginalLatestOnly'
              : 'forkOriginalUnavailable'
        const detail = agentSessionRecordShownName(store, record)?.trim()
        refusal.refusal.message = failureCopy.sayAgentSessionFailureEnglish(
          detail ? `${piece}Named` : piece,
          { agent: name, detail }
        )
        refusal.cause = new copyErr.AgentConversationCopyError(refusal.refusal.message)
      }
      throw refusal
    }
    if (
      !capability ||
      (capability !== 'portable' &&
        (!metadata?.transcriptImport || !host.deps.adapter.copyConversation))
    ) {
      throw copyErr.agentConversationCopyRefusal(
        'structured_agent_session_unsupported',
        { reason: 'hostUnsupported' },
        `${name} cannot copy a chat. Update ${name}, then try again.`
      )
    }
    if (
      record.provider !== input.agent ||
      !sessionRecord.agentSessionExecutionLocationsEqual(record.location, input.location) ||
      input.sessionId === input.envelope.sessionId
    ) {
      fail(`${name} could not open the source chat in this workspace. Open it again and try again.`)
    }
    if (forkBoundary.hasUnconfirmedForkContextTransition(record, false)) {
      const rewindPending =
        record.rewind?.phase === 'prepared' || record.rewind?.phase === 'provider-succeeded'
      fail(noContextMessage, rewindPending ? 'rewindUnconfirmed' : 'conversationCleared')
    }
    const anchor = record.forkedFrom?.childBoundary
    const compareSubmissions = capability === 'tip' || input.agent === 'antigravity'
    const read = await host.forkBoundary(
      record.sessionId,
      input.throughItemId,
      anchor?.kind === 'item' ? anchor.itemId : undefined,
      compareSubmissions,
      input.agent === 'antigravity'
    )
    const boundary = (mode: typeof capability) =>
      forkBoundary.structuredAgentSessionForkBoundary(
        read.snapshot,
        record,
        input.throughItemId,
        mode,
        read.antigravityContext
      ) ??
      fail(
        `${name} could not find this response in the current chat. Open the chat again and try again.`
      )
    let selected = boundary(capability)
    const inherited = isInheritedAgentSessionItem(read.snapshot.items, anchor, input.throughItemId)
    // Orca copies a reply the agent's own copy cannot reach (an inherited one goes to the original
    // unless this chat has no conversation yet) or past its available tip.
    if (
      (capability === 'checkpoint' &&
        (!head ||
          (!inherited &&
            !nativeForkCopyReaches(selected.checkpoint.selectedItemId, head.handle)))) ||
      (capability === 'tip' &&
        declared?.portableFork &&
        (!selected.latest ||
          !head ||
          pendingClear ||
          acpForkSupport.readAcpForkSupport(input.agent) === 'unsupported'))
    ) {
      capability = 'portable'
      selected = boundary(capability)
    }
    const portable = capability === 'portable'
    if (!portable && (!head || pendingClear)) {
      fail(noContextMessage, 'conversationCleared')
    }
    // A portable fork copies this chat's own rows, inherited ones included, so it never needs the original.
    if (!portable && record.forkedFrom && inherited) {
      const ancestorExists =
        store.selectWritableRecord(record.forkedFrom.sessionId).kind !== 'missing'
      // A forked Antigravity session holds its own independent DB (0..M), so if the ancestor was
      // deleted, fall through and fork directly from this child session.
      if (ancestorExists || input.agent !== 'antigravity' || capability !== 'checkpoint') {
        input = {
          ...input,
          sessionId: record.forkedFrom.sessionId,
          throughItemId: forkBoundary.resolveInheritedAncestorThroughItemId(
            input.throughItemId,
            head?.handle.nativeId,
            store.getRecord(record.forkedFrom.sessionId)
          )
        }
        original = true
        continue
      }
    }
    const admissions = store.admittedSendCount(record.sessionId)
    const workspaceCwd =
      record.launchDirectory ??
      (await host.deps.resolveWorkspacePath?.(record.location.workspaceId)) ??
      fail(
        `${name} could not open the source workspace. Open it again and try again.`,
        'launchFolderMissing'
      )
    const providerSessionId = head && metadata?.sessionHistory.rowSessionId(head)
    const usesTipCopy =
      !portable && (capability === 'tip' || (input.agent === 'antigravity' && selected.latest))
    const effectiveCapability: 'checkpoint' | 'tip' | 'portable' = usesTipCopy ? 'tip' : capability
    const effectiveSelected =
      effectiveCapability === capability ? selected : boundary(effectiveCapability)
    if (
      usesTipCopy &&
      providerSessionId &&
      effectiveSelected.latest &&
      !effectiveSelected.checkpoint.settled
    ) {
      const launchEnv = { ...process.env, ...(await host.deps.resolveLaunchEnv?.(input.agent)) }
      effectiveSelected.checkpoint.settled = await importedAgentSessionForkTipSettled({
        record,
        providerSessionId,
        selectedItemId: effectiveSelected.checkpoint.selectedItemId,
        workspaceCwd,
        launchEnv
      })
    }
    // A running turn's reply is left out of the copy; one with no turn record (imported) is final.
    if (portable && effectiveSelected.checkpoint.turnId && !effectiveSelected.checkpoint.settled) {
      fail(
        `${name} can only fork a finished response. Wait for it to finish, then try again.`,
        'turnActive'
      )
    }
    if (
      (capability === 'tip' && !effectiveSelected.latest) ||
      (usesTipCopy && !effectiveSelected.checkpoint.settled)
    ) {
      fail(
        `${name} can only fork its latest finished response. Wait for it to finish, then try again.`,
        'turnActive'
      )
    }
    const throughItemId = input.throughItemId
    const requireCurrent = async () => {
      const current = store.requireWritableRecord(record.sessionId)
      const currentAnchor = current.forkedFrom?.childBoundary
      const currentRead = await host.forkBoundary(
        record.sessionId,
        throughItemId,
        currentAnchor?.kind === 'item' ? currentAnchor.itemId : undefined,
        compareSubmissions
      )
      const { snapshot } = currentRead
      const boundaryNow = forkBoundary.hasUnconfirmedForkContextTransition(
        current,
        !portable && activeProviderContext(current).pendingClear
      )
        ? null
        : forkBoundary.structuredAgentSessionForkBoundary(
            snapshot,
            current,
            throughItemId,
            effectiveCapability
          )
      if (
        !sessionRecord.agentSessionExecutionLocationsEqual(current.location, record.location) ||
        boundaryNow?.retained !== effectiveSelected.retained ||
        (usesTipCopy &&
          (store.admittedSendCount(record.sessionId) !== admissions ||
            currentRead.submissionsToken !== read.submissionsToken ||
            !boundaryNow.latest))
      ) {
        fail(`${name} could not finish the copy because the source context changed. Try again.`)
      }
      return { snapshot, boundary: boundaryNow! }
    }
    await requireCurrent()
    return {
      record,
      proof: {
        sessionId: record.sessionId,
        throughItemId,
        capability: effectiveCapability,
        retained: effectiveSelected.retained,
        location: record.location,
        submissionsToken: read.submissionsToken
      },
      metadata,
      transcriptImport: metadata?.transcriptImport,
      selected: effectiveSelected,
      sourceHead: head,
      providerSessionId,
      requireCurrent,
      fail,
      throughItemId
    }
  }
}
