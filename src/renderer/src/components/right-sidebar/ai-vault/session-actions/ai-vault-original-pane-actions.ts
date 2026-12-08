import { useCallback, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import { activateTabAndFocusPane } from '@/lib/workspace/tabs/activate-tab-and-focus-pane'
import { activateAndRevealWorkspace } from '@/lib/workspace/activation/worktree-activation'
import { findFolderWorkspaceOwner } from '@/lib/workspace/ownership/folder-workspace-runtime-owner'
import { useAppStore } from '@/store/index'
import { isAuxiliaryWorkbenchWindow } from '@/store/slices/right-sidebar/right-sidebar-dock-mode'
import {
  selectRunningAgentTargets,
  useGlobalAgentDirectoryStore
} from '@/window-bus/global-agent-directory-store'
import {
  delegateActivateWorkspaceInPrimary,
  delegateVaultJumpToOriginalPane
} from '@/window-bus/right-sidebar-delegation-client'
import {
  selectWorktreesByRepo,
  selectDetectedWorktreesByRepo,
  selectFolderWorkspaces
} from '@/store/workspaces/catalog/workspace-record-fields'
import {
  activateAiVaultStructuredSession,
  openDesktopStructuredSession
} from '@/lib/agent-session/open/activate-ai-vault-structured-session'
import { isBotGroupMemberSession } from '../../../../../../shared/bots/bot-group'
import { findStructuredAgentSessionTab } from '@/lib/agent-session/structured-agent-session-tab-activation'
import { flashChatPaneRim } from '@/components/terminal-pane/input/focus/focused-pane-rim-flash'
import { translate } from '@/i18n/i18n'
import { makePaneKey, parsePaneKey } from '../../../../../../shared/workspace-layout/stable-pane-id'
import { parseWorkspaceKey } from '../../../../../../shared/workspace/identity/workspace-scope'
import {
  findOriginalAiVaultSessionPane,
  promptsMatchSession,
  type AiVaultOriginalPaneTarget
} from './ai-vault-original-pane'
import {
  createLazyAiVaultOriginalPaneIndex,
  findAiVaultSessionLiveStateInIndex,
  findOriginalAiVaultSessionPaneInIndex
} from './ai-vault-original-pane-index'
import type { AgentDotState } from '@/components/agent/status/AgentStateDot'
import type { AiVaultSession } from '../../../../../../shared/ai-vault/contracts/ai-vault-types'

export function useAiVaultOriginalPaneActions(): {
  getOriginalPaneTarget: (
    session: AiVaultSession
  ) => ReturnType<typeof findOriginalAiVaultSessionPane>
  getSessionLiveState: (session: AiVaultSession) => AgentDotState | null
  isStructuredSessionOpen: (session: AiVaultSession) => boolean
  /** Settles false when the pane is gone and nothing was switched. */
  jumpToOriginalPane: (session: AiVaultSession) => Promise<boolean>
  jumpToWorktree: (worktreeId: string) => void
} {
  const originalPaneLookupState = useAppStore(
    useShallow((s) => ({
      agentStatusByPaneKey: s.agentStatusByPaneKey,
      agentConversationsByPaneKey: s.agentConversationsByPaneKey,
      repos: s.repos,
      worktreesByRepo: selectWorktreesByRepo(s),
      detectedWorktreesByRepo: selectDetectedWorktreesByRepo(s),
      folderWorkspaces: selectFolderWorkspaces(s),
      projectGroups: s.projectGroups,
      restoredRuntimeHostIdByWorkspaceSessionKey: s.restoredRuntimeHostIdByWorkspaceSessionKey,
      activeWorkspaceExecutionHostId: s.activeWorkspaceExecutionHostId,
      activeWorktreeId: s.activeWorktreeId,
      runtimeEnvironments: s.runtimeEnvironments,
      runtimeEnvironmentCatalogHydrated: s.runtimeEnvironmentCatalogHydrated,
      removedRuntimeEnvironmentIds: s.removedRuntimeEnvironmentIds,
      settings: s.settings,
      sleepingAgentSessionsByPaneKey: s.sleepingAgentSessionsByPaneKey,
      tabsByWorktree: s.tabsByWorktree,
      terminalLayoutsByTabId: s.terminalLayoutsByTabId,
      unifiedTabsByWorktree: s.unifiedTabsByWorktree
    }))
  )

  const globalAgentTargets = useGlobalAgentDirectoryStore(selectRunningAgentTargets)

  const isStructuredSessionOpen = useCallback(
    (session: AiVaultSession): boolean => {
      const structured = session.structuredSession
      if (!structured) {
        return false
      }
      if (
        findStructuredAgentSessionTab(originalPaneLookupState.unifiedTabsByWorktree, {
          workspaceId: structured.workspaceId,
          sessionId: structured.sessionId
        })
      ) {
        return true
      }
      if (!isAuxiliaryWorkbenchWindow()) {
        return false
      }
      return globalAgentTargets.some(
        (target) =>
          target.kind === 'structured-chat' &&
          target.sessionId === structured.sessionId &&
          target.worktreeId === structured.workspaceId
      )
    },
    [globalAgentTargets, originalPaneLookupState.unifiedTabsByWorktree]
  )
  // Build on first lookup because loading, filtered, or collapsed views may render no rows.
  const getOriginalPaneIndex = useMemo(
    () => createLazyAiVaultOriginalPaneIndex(originalPaneLookupState),
    [originalPaneLookupState]
  )

  const getOriginalPaneTarget = useCallback(
    (session: AiVaultSession): AiVaultOriginalPaneTarget | null => {
      const localTarget = findOriginalAiVaultSessionPaneInIndex(getOriginalPaneIndex(), session)
      if (localTarget || !isAuxiliaryWorkbenchWindow()) {
        return localTarget
      }
      const directMatch = globalAgentTargets.find(
        (target) =>
          target.kind === 'tui-terminal' &&
          target.paneId !== null &&
          target.agentId === session.agent &&
          target.sessionId === session.sessionId
      )
      if (directMatch && directMatch.paneId !== null) {
        return {
          paneKey: makePaneKey(directMatch.tabId, directMatch.paneId),
          worktreeId: directMatch.worktreeId,
          tabId: directMatch.tabId,
          leafId: directMatch.paneId
        }
      }
      for (const entry of Array.from(originalPaneLookupState.agentStatusByPaneKey.values())) {
        if (entry.agentType !== session.agent) {
          continue
        }
        const matched =
          entry.providerSession?.id === session.sessionId ||
          (entry.providerSession === undefined && promptsMatchSession(session, entry))
        if (!matched) {
          continue
        }
        const parsedEntryPane = parsePaneKey(entry.paneKey)
        const livePane = globalAgentTargets.find(
          (target) =>
            target.kind === 'tui-terminal' &&
            target.paneId !== null &&
            target.tabId === entry.tabId &&
            (parsedEntryPane === null || target.paneId === parsedEntryPane.leafId)
        )
        const leafId = parsedEntryPane?.leafId ?? livePane?.paneId ?? null
        if (livePane && leafId !== null) {
          return {
            paneKey: makePaneKey(livePane.tabId, leafId),
            worktreeId: livePane.worktreeId,
            tabId: livePane.tabId,
            leafId
          }
        }
      }
      return null
    },
    [getOriginalPaneIndex, globalAgentTargets, originalPaneLookupState.agentStatusByPaneKey]
  )

  const getSessionLiveState = useCallback(
    (session: AiVaultSession) =>
      findAiVaultSessionLiveStateInIndex(getOriginalPaneIndex(), session),
    [getOriginalPaneIndex]
  )

  const jumpToOriginalPane = useCallback(
    async function jumpToOriginalPane(session: AiVaultSession): Promise<boolean> {
      if (isAuxiliaryWorkbenchWindow()) {
        const delegated = await delegateVaultJumpToOriginalPane(session)
        if (delegated.missingPane) {
          toast.error(
            translate(
              'auto.components.right.sidebar.AiVaultPanel.originalPaneUnavailable',
              'Original pane is no longer available.'
            )
          )
        }
        return delegated.opened
      }
      if (
        session.structuredSession &&
        isBotGroupMemberSession(session.structuredSession.sessionId)
      ) {
        return activateAiVaultStructuredSession(session)
      }
      if (session.structuredSession && isStructuredSessionOpen(session)) {
        const result = await openDesktopStructuredSession(
          { kind: 'history', structuredSession: session.structuredSession, agent: session.agent },
          { retry: () => jumpToOriginalPane(session) }
        )
        if (result.kind !== 'opened') {
          return false
        }
        flashChatPaneRim(result.tab.id)
        return true
      }
      const target = findOriginalAiVaultSessionPane(useAppStore.getState(), session)
      if (!target) {
        toast.error(
          translate(
            'auto.components.right.sidebar.AiVaultPanel.originalPaneUnavailable',
            'Original pane is no longer available.'
          )
        )
        return false
      }

      if (!revealSessionWorkspace(target.worktreeId)) {
        return false
      }
      const state = useAppStore.getState()
      state.setActiveTabType('terminal', target.worktreeId)
      activateTabAndFocusPane(target.tabId, target.leafId, {
        flashFocusedPane: true,
        scrollToBottomIfOutputSinceLastView: true
      })
      return true
    },
    [isStructuredSessionOpen]
  )

  const jumpToWorktree = useCallback((worktreeId: string): void => {
    if (isAuxiliaryWorkbenchWindow()) {
      void delegateActivateWorkspaceInPrimary({ worktreeId }).catch(() => undefined)
      return
    }
    revealSessionWorkspace(worktreeId)
  }, [])

  return {
    getOriginalPaneTarget,
    getSessionLiveState,
    isStructuredSessionOpen,
    jumpToOriginalPane,
    jumpToWorktree
  }
}

function revealSessionWorkspace(workspaceId: string): boolean {
  if (activateAndRevealWorkspace(workspaceId) !== false) {
    return true
  }
  // Folder activation explains a refusal itself once it resolves the folder; anything else is gone.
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
