import { toast } from 'sonner'
import { adoptsCliConversations } from '../../../shared/agent-session/view/structured-agent-cli-conversation-adoption'
import type { AiVaultSession } from '../../../shared/ai-vault/contracts/ai-vault-types'
import { agentLabel } from '../../../shared/ai-vault/session-display/ai-vault-session-filters'
import { isBotGroupMemberSession } from '../../../shared/bots/bot-group'
import { createNonSecureContextUuid } from '../../../shared/identifiers/non-secure-context-uuid'
import { parseWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { describeAiVaultCliForkFailure } from '@/components/right-sidebar/ai-vault/session-actions/ai-vault-session-cli-fork'
import {
  notifyAiVaultSessionPreparationFailure,
  notifyAiVaultSessionQueued,
  resolveAiVaultSessionLaunchTargetOrNotify
} from '@/components/right-sidebar/ai-vault/session-actions/ai-vault-session-launch-feedback'
import {
  activateAiVaultResumeWorkspace,
  resumeAiVaultSessionInNewChat
} from '@/components/right-sidebar/ai-vault/session-actions/ai-vault-session-resume-in-chat-launch'
import { findOriginalAiVaultSessionPane } from '@/components/right-sidebar/ai-vault/session-actions/ai-vault-original-pane'
import { flashChatPaneRim } from '@/components/terminal-pane/input/focus/focused-pane-rim-flash'
import { translate } from '@/i18n/i18n'
import {
  activateAiVaultStructuredSession,
  openDesktopStructuredSession
} from '@/lib/agent-session/open/activate-ai-vault-structured-session'
import { buildAiVaultResumeStartupForWorktree } from '@/lib/agent-session/resume/history/ai-vault-resume-command'
import { describeAiVaultResumeFailure } from '@/lib/agent-session/resume/history/ai-vault-resume-refusal'
import {
  dropDeletedRemoteResumeCwd,
  prepareAiVaultSessionForFork,
  prepareAiVaultSessionForTerminalResume
} from '@/lib/agent-session/resume/history/ai-vault-session-resume-preparation'
import {
  assertAiVaultCopiedSessionLaunchAllowed,
  buildAiVaultCliForkStartupForWorktree,
  captureAiVaultCliForkOwner,
  readAiVaultCliForkLaunchSettings
} from '@/lib/agent-session/resume/history/ai-vault-session-fork-startup'
import { launchAiVaultSessionInNewTab } from '@/lib/agent-session/resume/history/launch-ai-vault-session'
import { findStructuredAgentSessionTab } from '@/lib/agent-session/structured-agent-session-tab-activation'
import { activateAndRevealWorkspace } from '@/lib/workspace/activation/worktree-activation'
import { findFolderWorkspaceOwner } from '@/lib/workspace/ownership/folder-workspace-runtime-owner'
import { activateTabAndFocusPane } from '@/lib/workspace/tabs/activate-tab-and-focus-pane'
import { useAppStore } from '@/store/index'
import {
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import {
  failedPrimaryDelegationActionMessage,
  isKnownPrimaryWorkspace,
  unavailablePrimaryWorkspaceMessage
} from './right-sidebar-delegation-payload-parsers'
import type {
  PrimaryDelegationActionResult,
  VaultJumpToOriginalPaneResult,
  VaultResumeSessionInPrimaryRequest
} from './right-sidebar-delegation-types'

function revealPrimarySessionWorkspace(workspaceId: string): boolean {
  const state = useAppStore.getState()
  if (state.activeView !== 'terminal') {
    state.setActiveView('terminal')
  }
  if (activateAndRevealWorkspace(workspaceId) !== false) {
    return true
  }
  const scope = parseWorkspaceKey(workspaceId)
  const reported =
    scope?.type === 'folder' &&
    findFolderWorkspaceOwner(useAppStore.getState(), scope.folderWorkspaceId) !== null
  if (!reported) {
    toast.error(
      scope?.type === 'folder'
        ? translate(
            'auto.components.right.sidebar.AiVaultPanel.folderWorkspaceUnavailable',
            'Folder workspace is no longer available.'
          )
        : translate(
            'auto.components.right.sidebar.AiVaultPanel.worktreeUnavailable',
            'Worktree is no longer available.'
          )
    )
  }
  return false
}

export async function executePrimaryVaultJumpToOriginalPane(
  session: AiVaultSession
): Promise<VaultJumpToOriginalPaneResult> {
  const state = useAppStore.getState()
  if (state.activeView !== 'terminal') {
    state.setActiveView('terminal')
  }
  if (session.structuredSession && isBotGroupMemberSession(session.structuredSession.sessionId)) {
    const opened = await activateAiVaultStructuredSession(session)
    return {
      ok: opened,
      opened,
      ...(!opened ? { message: failedPrimaryDelegationActionMessage() } : {})
    }
  }
  if (
    session.structuredSession &&
    findStructuredAgentSessionTab(useAppStore.getState().unifiedTabsByWorktree, {
      workspaceId: session.structuredSession.workspaceId,
      sessionId: session.structuredSession.sessionId
    })
  ) {
    const result = await openDesktopStructuredSession(
      { kind: 'history', structuredSession: session.structuredSession, agent: session.agent },
      { retry: async () => (await executePrimaryVaultJumpToOriginalPane(session)).opened }
    )
    if (result.kind !== 'opened') {
      return { ok: false, opened: false, message: failedPrimaryDelegationActionMessage() }
    }
    flashChatPaneRim(result.tab.id)
    return { ok: true, opened: true }
  }

  const target = findOriginalAiVaultSessionPane(useAppStore.getState(), session)
  if (!target) {
    return { ok: false, opened: false, missingPane: true }
  }
  if (!revealPrimarySessionWorkspace(target.worktreeId)) {
    return { ok: false, opened: false, message: unavailablePrimaryWorkspaceMessage() }
  }
  useAppStore.getState().setActiveTabType('terminal', target.worktreeId)
  activateTabAndFocusPane(target.tabId, target.leafId, {
    flashFocusedPane: true,
    scrollToBottomIfOutputSinceLastView: true
  })
  return { ok: true, opened: true }
}

export async function executePrimaryVaultResumeSession(
  request: VaultResumeSessionInPrimaryRequest
): Promise<PrimaryDelegationActionResult> {
  const { session, targetWorktreeId, mode } = request
  const state = useAppStore.getState()
  if (state.activeView !== 'terminal') {
    state.setActiveView('terminal')
  }

  if (mode === 'new-chat') {
    if (!adoptsCliConversations(session.agent)) {
      return { ok: false, message: failedPrimaryDelegationActionMessage() }
    }
    const worktreeId = targetWorktreeId ?? state.activeWorktreeId
    if (!worktreeId) {
      const message = translate(
        'auto.components.right.sidebar.AiVaultPanel.openWorkspaceBeforeResuming',
        'Open a workspace before resuming a session.'
      )
      toast.error(message)
      return { ok: false, message }
    }
    if (!isKnownPrimaryWorkspace(state, worktreeId)) {
      return { ok: false, message: unavailablePrimaryWorkspaceMessage() }
    }
    await resumeAiVaultSessionInNewChat(
      session,
      session.agent,
      worktreeId,
      createNonSecureContextUuid()
    )
    return { ok: true }
  }

  if (mode === 'resume' && session.structuredSession) {
    const opened = await activateAiVaultStructuredSession(session)
    return opened ? { ok: true } : { ok: false, message: failedPrimaryDelegationActionMessage() }
  }

  const targetState = {
    projects: state.projects,
    settings: state.settings,
    folderWorkspaces: selectFolderWorkspaces(state),
    projectGroups: state.projectGroups,
    repos: state.repos,
    worktreesByRepo: selectWorktreesByRepo(state)
  }
  const targetId = resolveAiVaultSessionLaunchTargetOrNotify({
    sessionFilePath: session.filePath,
    sessionExecutionHostId: session.executionHostId,
    activeWorktreeId: state.activeWorktreeId,
    targetWorktreeId,
    targetState
  })
  if (!targetId) {
    return { ok: false, message: unavailablePrimaryWorkspaceMessage() }
  }

  const describeFailure =
    mode === 'new-cli'
      ? describeAiVaultCliForkFailure
      : (message: string) => describeAiVaultResumeFailure(new Error(message), session.agent)

  try {
    const startup =
      mode === 'new-cli'
        ? await (async () => {
            const owner = captureAiVaultCliForkOwner(session.executionHostId)
            const latest = useAppStore.getState()
            assertAiVaultCopiedSessionLaunchAllowed({
              state: latest,
              worktreeId: targetId.worktreeId,
              session
            })
            const settings = await readAiVaultCliForkLaunchSettings({
              owner,
              localSettings: latest.settings
            })
            const prepared = await prepareAiVaultSessionForFork(session)
            const target = await dropDeletedRemoteResumeCwd(prepared.session)
            const built = buildAiVaultCliForkStartupForWorktree({
              state: useAppStore.getState(),
              worktreeId: targetId.worktreeId,
              session: target,
              copied: prepared.copied,
              owner,
              settings
            })
            if (!built) {
              throw new Error(
                translate(
                  'auto.components.right.sidebar.AiVaultPanel.resumeInNewCliUnavailable',
                  'This session cannot be opened in the CLI.'
                )
              )
            }
            return built
          })()
        : await prepareAiVaultSessionForTerminalResume(session)
            .then(dropDeletedRemoteResumeCwd)
            .then((preparedSession) =>
              buildAiVaultResumeStartupForWorktree({
                state: useAppStore.getState(),
                worktreeId: targetId.worktreeId,
                session: preparedSession,
                commandOverride: useAppStore.getState().settings?.agentCmdOverrides?.[session.agent]
              })
            )

    const launch = launchAiVaultSessionInNewTab({
      agent: session.agent,
      worktreeId: targetId.worktreeId,
      ...startup
    })
    if (launch.tabId === null) {
      const outcome = await launch.runtimeLaunch
      if (outcome.status === 'failed') {
        const message =
          describeFailure(outcome.message) ||
          translate(
            'auto.lib.launch.agent.in.new.tab.11cce5cc77',
            'Could not launch {{value0}} in a new terminal.',
            { value0: agentLabel(session.agent) }
          )
        toast.error(message)
        return { ok: false, message }
      }
    }
    if (useAppStore.getState().activeWorktreeId !== targetId.worktreeId) {
      activateAiVaultResumeWorkspace(targetId.worktreeId)
    }
    notifyAiVaultSessionQueued(session.agent)
    return { ok: true }
  } catch (error) {
    notifyAiVaultSessionPreparationFailure(error, session.agent, describeFailure)
    const message =
      error instanceof Error && error.message.trim()
        ? describeFailure(error.message)
        : failedPrimaryDelegationActionMessage()
    return { ok: false, message }
  }
}
