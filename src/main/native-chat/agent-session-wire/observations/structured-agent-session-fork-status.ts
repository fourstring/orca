import type {
  AgentSessionStatusEvent,
  AgentSessionStatusSummary
} from '../../../../shared/agent-session/agent-session-wire'
import type { AgentSessionConversationView } from '../../../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import {
  acpForkRequiresRuntimeDiscovery,
  isAcpCheckpointForkUnsupported,
  readAcpForkSupport
} from '../../../acp/capabilities/acp-fork-support'
import { ACP_HANDLE_TRANSPORT } from '../../../acp/session/acp-structured-agent-definitions'
import { structuredAgentRuntimeMetadata } from '../../../runtime/agent-session/installation/structured-agent-runtime-metadata'
import type { StatusPublication } from './structured-agent-session-status-feed-deps'
import { structuredStatusSummariesEqual } from './structured-agent-session-status-summary-equality'

/** Dynamic ACP fork support/scope for open sessions so runtime observations move clients' option stamps. */
export function structuredSummaryForkFields(
  provider: AgentSessionConversationView['provider']
): Pick<AgentSessionStatusSummary, 'forkSupport' | 'forkScope'> {
  const definition = structuredAgentRuntimeMetadata(provider)?.definition
  if (
    !definition ||
    !acpForkRequiresRuntimeDiscovery(
      definition.capabilities.fork,
      definition.handleTransport === ACP_HANDLE_TRANSPORT,
      definition.capabilities.portableFork
    )
  ) {
    return {}
  }
  const observed = readAcpForkSupport(provider)
  const isAcpCheckpoint =
    definition.capabilities.fork === 'checkpoint' &&
    definition.handleTransport === ACP_HANDLE_TRANSPORT
  return {
    ...(observed !== 'unknown' ? { forkSupport: observed } : {}),
    ...(isAcpCheckpoint && isAcpCheckpointForkUnsupported(provider)
      ? { forkScope: 'tip' as const }
      : {})
  }
}

export function forkSupportStructuredStatusSummary(
  previous: AgentSessionStatusSummary
): AgentSessionStatusSummary | null {
  const { forkSupport: _forkSupport, forkScope: _forkScope, ...rest } = previous
  const summary: AgentSessionStatusSummary = {
    ...rest,
    ...structuredSummaryForkFields(previous.agent)
  }
  return structuredStatusSummariesEqual(previous, summary) ? null : summary
}

/** Broadcast newly observed ACP fork support/scope to all published sessions of `agent`. */
export function publishAgentForkSupportSummaries(
  published: Map<string, StatusPublication>,
  broadcast: (event: AgentSessionStatusEvent) => void,
  agent: string
): void {
  for (const [sessionId, publication] of published) {
    if (publication.summary.agent !== agent) {
      continue
    }
    const summary = forkSupportStructuredStatusSummary(publication.summary)
    if (summary) {
      published.set(sessionId, { ...publication, summary })
      broadcast({ type: 'status', session: summary })
    }
  }
}
