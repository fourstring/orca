import type { createStructuredAgentSessionForWorktree } from './structured-sessions/creation/structured-agent-session-create'
import { createStructuredAgentSessionForWorktreeLazily } from './structured-sessions/creation/structured-agent-session-create-lazy'
import { markBackgroundTablessSession } from '../../session-tabs/chat/background-tabless-chat-sessions'

/** Background work: a chat with no tab, which opening it later (`agentSession.reveal`) adds. */
export async function createBackgroundStructuredAgentSession(
  args: Omit<Parameters<typeof createStructuredAgentSessionForWorktree>[0], 'person'> & {
    /** Optional caller-side intended person when dispatched via bot-chat-session's union create. */
    person?: Parameters<typeof createStructuredAgentSessionForWorktree>[0]['person']
  }
): ReturnType<typeof createStructuredAgentSessionForWorktree> {
  const created = await createStructuredAgentSessionForWorktreeLazily({ ...args, person: 'no-one' })
  // Founding records every new chat as having a tab; this one has none for a restart to restore, yet
  // stays open, so orchestration mail still reaches it.
  if (created.ok) {
    if (args.person === undefined || args.person === 'no-one') {
      markBackgroundTablessSession(args.runtime, args.envelope.sessionId)
    }
    await (
      await args.ensureHost()
    ).setSessionTabVisibility(args.envelope.sessionId, false, undefined, {
      background: true
    })
  }
  return created
}
