// Shared tab publication call for at-rest and acquired structured session creation.

import type { StructuredAgentId } from '../../../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import type { TabPerson } from '../../../../../bots/team-share/teammate-rules'
import type { VerifiedSourceGroupAnchor } from '../../../../../persistence/terminal-topology/pane-admission/source-group-anchor'
import type { StructuredSessionSurface } from '../../../../agent-session/lifecycle/structured-agent-session-close'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import type { ChatTabPlacement } from '../../../../session-tabs/chat/agent-session-tab-layout'

export type CreatedChatTabPublishOptions = {
  capture?: (surface: StructuredSessionSurface) => void
  placedByWindow?: boolean
  tabPlacement?: ChatTabPlacement
  sourceAnchor?: VerifiedSourceGroupAnchor
  requirePublishedTab?: boolean
  onTabPublicationError?: (error: unknown) => void
}

export function publishCreatedStructuredChatTab(args: {
  runtime: OrcaRuntimeService
  person: TabPerson
  workspaceId: string
  sessionId: string
  agent: StructuredAgentId
  activate: boolean
  tabId?: string
  options: CreatedChatTabPublishOptions
}): Promise<void> {
  const { options } = args
  return args.runtime
    .publishStructuredAgentSessionTab({
      person: args.person,
      workspaceId: args.workspaceId,
      sessionId: args.sessionId,
      agent: args.agent,
      activate: args.activate,
      ...(options.capture ? { capture: options.capture } : {}),
      ...(options.placedByWindow ? { placedByWindow: true } : {}),
      ...(options.tabPlacement ? { placement: options.tabPlacement } : {}),
      ...(options.sourceAnchor ? { sourceAnchor: options.sourceAnchor } : {}),
      ...(options.requirePublishedTab ? { requirePublishedTab: true } : {}),
      ...(args.tabId ? { tabId: args.tabId } : {})
    })
    .catch((error: unknown) => {
      options.onTabPublicationError?.(error)
      throw error
    })
}
