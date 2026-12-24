import type { RuntimeTerminalCreate } from '../../../../../../../../shared/terminal/runtime/runtime-terminal-create-contract'
import type { AgentLaunchPreferences } from '../../../../../../../../shared/agent-session/lifecycle/operations/agent-session-host-authority'
import type { TuiAgent } from '../../../../../../../../shared/agent-launch/catalog/tui-agent'
import { workerTabPerson } from '../../../../../../../bots/team-share/chat-tab-person'
import type { AgentLaunchSurfaceFactory } from '../../../../../../../agent-launch/agent-launch-surface-factories'
import type { OrcaRuntimeService } from '../../../../../../orca-runtime'
import type { OrchestrationDb } from '../../../../../../orchestration/db/orchestration-db'
import type { OrchestrationEntryCaller } from '../../../../../../orchestration/addressing/orchestration-caller-identity'
import type { OrchestrationCompatibilityEvidence } from '../../../../../../../../shared/orchestration/orchestration-compatibility-evidence'
import type { OrchestrationPartyIdentity as OrchestrationCallerIdentity } from '../../../../../../../../shared/orchestration/mailbox/orchestration-party-identity'
import type { NewChatTabPerson } from '../../../../../../../bots/team-share/teammate-rules'
import type { CoordinatorChatPermission } from '../worker-chat-permission'
import type { WorkerStartInput } from '../worker-start-input'
import { resolveWorkerSourceAnchor } from './worker-source-anchor'
import {
  createExistingWorktreeWorkerTerminal,
  createStructuredWorkerSessionForWorktree,
  type WorkerEffect
} from './worker-placement-topology'

export type WorkerStructuredSession = Awaited<
  ReturnType<typeof createStructuredWorkerSessionForWorktree>
>

type WorkerSurfaceFactoryArgs = {
  runtime: OrcaRuntimeService
  db: OrchestrationDb
  dispatchId: string
  taskId: string
  params: WorkerStartInput
  requestedWorktree: string
  createsWorktree: boolean
  coordinator: OrchestrationCallerIdentity | null
  callerSession: OrchestrationEntryCaller | undefined
  orchestrationCompatibilityEvidence: OrchestrationCompatibilityEvidence | undefined
  requireSourceAnchor?: boolean
  parentPermission?: CoordinatorChatPermission
  launch: { preferences?: AgentLaunchPreferences }
  effects: WorkerEffect[]
}

/** Create worker-specific background chat/redrive/mailbox or worker-task terminal without moving the sidebar. */
export function workerSurfaceFactory(
  args: WorkerSurfaceFactoryArgs,
  agent: TuiAgent,
  onTerminalCreation: (terminal: RuntimeTerminalCreate) => void,
  onStructuredSession: (session: WorkerStructuredSession) => void,
  startupPrompt: string | undefined,
  onStartupPromptCarry: ((carried: boolean) => void) | undefined
): AgentLaunchSurfaceFactory {
  const recordSurfaceStage = (worktreeId: string): void => {
    args.db.recordWorkerStage({
      dispatchId: args.dispatchId,
      stage: 'terminal_creating',
      worktreeId,
      effects: args.effects
    })
  }
  const sourceAnchorFor = (worktreeId: string, person: NewChatTabPerson) => {
    const resolved = resolveWorkerSourceAnchor({
      runtime: args.runtime,
      db: args.db,
      params: args.params,
      requestedWorktree: args.requestedWorktree,
      createsWorktree: args.createsWorktree,
      worktreeId,
      person,
      coordinator: args.coordinator,
      callerSession: args.callerSession,
      orchestrationCompatibilityEvidence: args.orchestrationCompatibilityEvidence,
      requireSourceAnchor: args.requireSourceAnchor
    })
    if (resolved.kind === 'refused') {
      throw resolved.error
    }
    return resolved.kind === 'anchored' ? resolved.anchor : undefined
  }
  return {
    createStructuredSession: async ({ worktreeId }) => {
      recordSurfaceStage(worktreeId)
      const dispatch = args.db.getDispatchContextById(args.dispatchId)
      const person = workerTabPerson(args.runtime.bots.list(), dispatch, worktreeId)
      const sourceAnchor = sourceAnchorFor(worktreeId, person)
      const session = await createStructuredWorkerSessionForWorktree({
        runtime: args.runtime,
        db: args.db,
        worktreeId,
        agent,
        dispatchId: args.dispatchId,
        parentPermission: args.parentPermission,
        ...(args.launch.preferences ? { launchPreferences: args.launch.preferences } : {}),
        effects: args.effects,
        person,
        ...(sourceAnchor ? { sourceAnchor } : {})
      })
      onStructuredSession(session)
      return {
        sessionId: session.identity.sessionId,
        handle: session.identity.handle,
        fence: session.fence
      }
    },
    createTerminalAgent: async ({ worktreeId }) => {
      recordSurfaceStage(worktreeId)
      const dispatch = args.db.getDispatchContextById(args.dispatchId)
      const person = workerTabPerson(args.runtime.bots.list(), dispatch, worktreeId)
      const sourceAnchor = sourceAnchorFor(worktreeId, person)
      const terminal = await createExistingWorktreeWorkerTerminal({
        runtime: args.runtime,
        worktreeId,
        agent,
        ...(args.launch.preferences ? { launchPreferences: args.launch.preferences } : {}),
        ...(startupPrompt ? { startupPrompt } : {}),
        ...(onStartupPromptCarry ? { onStartupPromptCarry } : {}),
        taskId: args.taskId,
        effects: args.effects,
        person,
        ...(sourceAnchor ? { sourceAnchor } : {})
      })
      onTerminalCreation(terminal)
      return {
        handle: terminal.handle,
        terminalCreation: terminal,
        ...(terminal.warning ? { warning: terminal.warning } : {})
      }
    }
  }
}
