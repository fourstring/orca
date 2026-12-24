import type { AgentSessionWriteFailure } from '../../../../../shared/agent-session/failures/agent-session-write-failure'
import type {
  WindowReply,
  WindowReplyRefusal
} from '../../../../../shared/window-ownership/window-request'
import type { StructuredAgentSessionGuardedSendResult } from '@/components/native-chat/session/structured/delivery/structured-agent-session-message-sender'
import { refused, toWindowReplyRefusalReason } from './window-note-receiver-context'

const INVALID_REASON_GROUPS: readonly (readonly [
  WindowReplyRefusal['reason'],
  readonly string[]
])[] = [
  [
    'invalid_request',
    ['requestMalformed', 'operationIdInvalid', 'queueTooLarge', 'attachmentExpired']
  ],
  ['id_conflict', ['messageIdReused', 'operationRefusedEarlier']],
  ['missing_tab', ['conversationCleared', 'savedConversationMissing', 'launchFolderMissing']],
  [
    'forbidden',
    [
      'promptPending',
      'fullAccessAsRoot',
      'autoPermissionUnavailable',
      'notSignedIn',
      'managedAccountUnsupported',
      'managedAccountEnvOverride',
      'botToolsNeedStatusHooks',
      'botToolsGatewayOutdated'
    ]
  ],
  [
    'busy',
    [
      'turnActive',
      'providerStarting',
      'conversationCommandInFlight',
      'handoffInFlight',
      'backgroundTasksRunning',
      'workerTaskOpen',
      'messagesUnsettled',
      'accountSwitchInProgress',
      'clearUnconfirmed',
      'conversationCommandUnconfirmed'
    ]
  ],
  [
    'binding_changed',
    [
      'conversationOpenInTerminal',
      'conversationOpenElsewhere',
      'claudeBackgroundSessionOwned',
      'continuationSuperseded'
    ]
  ],
  [
    'unsupported',
    [
      'cliMissing',
      'agentCommandNotRunnable',
      'runtimeNotInstalled',
      'goalsUnsupported',
      'goalsDisabled'
    ]
  ]
]

const INVALID_OPERATION_REFUSALS = new Map<string, WindowReplyRefusal['reason']>(
  INVALID_REASON_GROUPS.flatMap(([reason, codes]) =>
    codes.map((code): [string, WindowReplyRefusal['reason']] => [code, reason])
  )
)

const CONFLICT_BINDING = [
  'conversationHeldElsewhere',
  'claimConflicted',
  'identityMismatch',
  'tabIdTaken'
]
const OWNERSHIP_BINDING = [
  'leaseMoved',
  'spawnIdentityMismatch',
  'replaySuperseded',
  'conversationHeldElsewhere',
  'claimConflicted'
]

function mapNotRecordedChatFailure(failure: AgentSessionWriteFailure): WindowReply['result'] {
  if (failure.kind === 'unconfirmed') {
    return { status: 'unknown', stage: 'submitted', reason: 'unconfirmed' }
  }
  if (failure.kind === 'failed') {
    return refused('window_unavailable')
  }
  const reason = failure.details?.reason ?? ''
  switch (failure.code) {
    case 'structured_agent_session_unsupported':
      return refused('unsupported')
    case 'agent_session_operation_expired':
      return refused('timeout')
    case 'agent_session_operation_capacity':
    case 'execution_owner_reconciling':
      return refused('busy')
    case 'agent_session_operation_conflict':
      return refused(reason === 'handoffInFlight' ? 'busy' : 'id_conflict')
    case 'agent_session_conflict':
      return refused(CONFLICT_BINDING.includes(reason) ? 'binding_changed' : 'busy')
    case 'agent_session_checkpoint_stale':
      return refused(reason === 'recordMissing' ? 'missing_tab' : 'binding_changed')
    case 'agent_session_item_revision_stale':
    case 'agent_session_already_resolved':
      return refused('binding_changed')
    case 'agent_session_ownership_unknown':
      return refused(
        reason === 'recordMissing'
          ? 'missing_tab'
          : OWNERSHIP_BINDING.includes(reason)
            ? 'binding_changed'
            : 'window_unavailable'
      )
    case 'agent_session_identity_required':
      return refused(
        reason === 'recordMissing' || reason === 'transcriptNotFound'
          ? 'missing_tab'
          : 'window_unavailable'
      )
    case 'agent_session_operation_unknown':
      return reason === 'rewindUnconfirmed'
        ? refused('busy')
        : { status: 'unknown', stage: 'submitted', reason: 'unconfirmed' }
    case 'agent_session_operation_invalid':
      return refused(INVALID_OPERATION_REFUSALS.get(reason) ?? 'window_unavailable')
    case 'agent_session_journal_unreadable':
    case 'agent_session_owner_restart_failed':
      return refused('window_unavailable')
  }
}

const GUARDED_NOT_SENT_REFUSALS: Partial<Record<string, WindowReplyRefusal['reason']>> = {
  expired: 'timeout',
  timeout: 'timeout',
  held: 'busy',
  'unsupported-target': 'unsupported',
  'runtime-mismatch': 'binding_changed',
  'runtime-environment-changed': 'binding_changed',
  'precheck-failed': 'binding_changed',
  stopped: 'cancelled',
  'dropped-before-send': 'cancelled',
  empty: 'invalid_request',
  'message-too-large': 'invalid_request'
}

export function mapGuardedChatSettlement(
  result: StructuredAgentSessionGuardedSendResult,
  expectedSessionId: string,
  tabId: string
): WindowReply['result'] {
  if (result.kind === 'recorded') {
    return result.sessionId === expectedSessionId
      ? { status: 'completed', stage: 'recorded', tabId }
      : { status: 'unknown', stage: 'submitted', reason: 'unconfirmed' }
  }
  if (result.kind === 'possibly-sent') {
    const reason =
      result.reason === 'timeout'
        ? 'timeout'
        : result.reason === 'dropped-after-send'
          ? 'lost'
          : 'unconfirmed'
    return { status: 'unknown', stage: 'submitted', reason }
  }
  if (result.proof === 'not-recorded') {
    return mapNotRecordedChatFailure(result.failure)
  }
  if (result.guardReason) {
    return refused(toWindowReplyRefusalReason(result.guardReason, 'window_unavailable'))
  }
  return refused(GUARDED_NOT_SENT_REFUSALS[result.reason] ?? 'window_unavailable')
}
