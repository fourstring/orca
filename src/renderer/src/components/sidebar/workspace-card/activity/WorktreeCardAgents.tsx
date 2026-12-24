import React, { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { useAppStore } from '@/store/index'
import { useNow } from '@/lib/window-activity/use-now'
import { useAgentPresentation } from './useWorktreeAgentRows'
import { useHostRootKeys } from './use-worktree-agent-host-roots'
import { KeyedSummary } from './worktree-card-agent-keyed-summary'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import { useWorktreeAgentDisplay } from './use-worktree-agent-display'
import { cn } from '@/lib/class-names'
import { useFocusedAgentPaneKey } from './focused-agent-row-highlight'
import { CompactAgentExpansion } from './worktree-card-compact-agents'
import { revealCompactAgentCard } from '../../worktree-list/navigation/worktree-sidebar-reveal'
import { useWorktreeAgentExpansionState } from './worktree-card-agents-expansion-state'
import { useTranslate } from '@/i18n/use-translate'
import { useWorktreeAgentActivation } from './use-worktree-agent-activation'
import {
  useIsWorktreePickingDesktopNoteTarget,
  useIsWorktreePickingSendTarget,
  useWorktreeAgentSendTargets,
  useWorktreeDesktopNotePicker
} from './use-worktree-agent-send-targets'
import { AgentBranches } from './worktree-card-agent-branches'
import { WorktreeCardRemoteNoteTargets } from './WorktreeCardRemoteNoteTargets'

const stopBubble = (event: React.SyntheticEvent) => event.stopPropagation()
type Props = {
  worktreeId: string
  /** The card's host; local and remote copies can share a workspace ID, so activation must name it. */
  executionHostId?: ExecutionHostId
  /** Fold compact agents behind the mark stack in the details row. */
  newCardStyle?: boolean
  className?: string
}

export default React.memo(function WorktreeCardAgents({
  worktreeId,
  executionHostId,
  newCardStyle = false,
  className
}: Props) {
  const allRoots = useAgentPresentation(
    `roots\0${worktreeId}`,
    useCallback((p) => p.display.roots(worktreeId), [worktreeId])
  )
  const roots = useHostRootKeys(worktreeId, executionHostId, allRoots)
  const pickingDesktopNoteTarget = useIsWorktreePickingDesktopNoteTarget(
    worktreeId,
    executionHostId
  )
  return roots.length || pickingDesktopNoteTarget ? (
    <WorktreeCardAgentsGate
      worktreeId={worktreeId}
      executionHostId={executionHostId}
      newCardStyle={newCardStyle}
      roots={roots}
      hostFiltered={roots !== allRoots}
      pickingDesktopNoteTarget={pickingDesktopNoteTarget}
      className={className}
    />
  ) : null
})

const getAppStoreState = (): ReturnType<typeof useAppStore.getState> => useAppStore.getState()

function WorktreeCardAgentsGate({
  worktreeId,
  executionHostId,
  newCardStyle = false,
  roots,
  hostFiltered,
  pickingDesktopNoteTarget,
  className
}: Props & { roots: readonly string[]; hostFiltered: boolean; pickingDesktopNoteTarget: boolean }) {
  const display = useWorktreeAgentDisplay()
  const compact = display.agentActivityDisplayMode === 'compact'
  const expansion = useWorktreeAgentExpansionState(worktreeId, executionHostId)
  const pickingLocalSendTarget = useIsWorktreePickingSendTarget(
    worktreeId,
    newCardStyle && compact && !pickingDesktopNoteTarget
  )
  const pickingSendTarget = pickingDesktopNoteTarget || pickingLocalSendTarget
  const foldedInNewStyle =
    newCardStyle && compact && !pickingSendTarget && !expansion.compactRootListExpanded
  const rootRef = useRef<HTMLDivElement | null>(null)
  const previousExpanded = useRef(expansion.compactRootListExpanded)
  useLayoutEffect(() => {
    const wasExpanded = previousExpanded.current
    previousExpanded.current = expansion.compactRootListExpanded
    if (!wasExpanded && expansion.compactRootListExpanded && compact) {
      // Defer reveal one frame to avoid synchronous sidebar layout during the opening animation.
      const handle = requestAnimationFrame(() => revealCompactAgentCard(rootRef.current))
      return () => cancelAnimationFrame(handle)
    }
    return undefined
  }, [compact, expansion.compactRootListExpanded])
  if (foldedInNewStyle) {
    return null
  }
  return (
    <WorktreeCardAgentsBody
      worktreeId={worktreeId}
      executionHostId={executionHostId}
      newCardStyle={newCardStyle}
      display={display}
      expansion={expansion}
      rootRef={rootRef}
      roots={roots}
      hostFiltered={hostFiltered}
      className={className}
    />
  )
}

function WorktreeCardAgentsBody({
  worktreeId,
  executionHostId,
  newCardStyle = false,
  display,
  expansion,
  rootRef,
  roots,
  hostFiltered,
  className
}: Props & {
  display: ReturnType<typeof useWorktreeAgentDisplay>
  expansion: ReturnType<typeof useWorktreeAgentExpansionState>
  rootRef: React.RefObject<HTMLDivElement | null>
  roots: readonly string[]
  hostFiltered: boolean
}) {
  const t = useTranslate()
  const focusedPaneKey = useFocusedAgentPaneKey(worktreeId)
  const onActivate = useWorktreeAgentActivation(worktreeId, executionHostId)
  const { dropAgentStatus: onDismiss, sendPromptToSidebarAgentTarget: send } = getAppStoreState()
  const desktopPicker = useWorktreeDesktopNotePicker(worktreeId, executionHostId)
  const targets = useWorktreeAgentSendTargets(worktreeId, executionHostId, desktopPicker)
  const onSend = useCallback(
    (key: string) => {
      void send(key)
    },
    [send]
  )
  const { toggleLineageParent: toggleLineage, toggleIdleChildGroup: toggleIdle } = expansion
  const compact = display.agentActivityDisplayMode === 'compact'
  const now = useNow(30_000)
  const context = useMemo(
    () => ({
      worktreeId,
      agentActivityDisplayMode: display.agentActivityDisplayMode,
      showAgentModels: display.showAgentModels,
      expansion,
      focusedPaneKey,
      onActivate,
      onDismiss,
      targets,
      onSend,
      toggleLineage,
      toggleIdle,
      now
    }),
    [
      worktreeId,
      display.agentActivityDisplayMode,
      display.showAgentModels,
      expansion,
      focusedPaneKey,
      onActivate,
      onDismiss,
      targets,
      onSend,
      toggleLineage,
      toggleIdle,
      now
    ]
  )
  const summary = !newCardStyle && compact && roots.length > 1 && !targets
  return (
    <div
      ref={rootRef}
      className={cn(compact ? 'flex flex-col mt-1 gap-0.5' : 'flex flex-col mt-1', className)}
      onClick={stopBubble}
      onDoubleClick={stopBubble}
      onMouseDown={stopBubble}
      onPointerDown={stopBubble}
      role="tree"
      aria-label={t('auto.components.sidebar.WorktreeCardAgents.1b0a156717', 'Agents')}
      data-compact-agent-list={compact || undefined}
    >
      {summary ? (
        <div
          className={cn(
            'compact-agent-summary-panel',
            expansion.compactRootListExpanded && 'compact-agent-summary-panel-expanded'
          )}
        >
          <KeyedSummary
            worktreeId={worktreeId}
            roots={roots}
            hostFiltered={hostFiltered}
            expanded={expansion.compactRootListExpanded}
            onToggle={expansion.toggleCompactRootList}
          />
          <CompactAgentExpansion expanded={expansion.compactRootListExpanded}>
            <AgentBranches
              keysToRender={roots}
              context={context}
              timerActive={expansion.compactRootListExpanded}
              root
            />
          </CompactAgentExpansion>
        </div>
      ) : (
        <AgentBranches keysToRender={roots} context={context} timerActive root />
      )}
      {desktopPicker ? (
        <WorktreeCardRemoteNoteTargets
          picker={desktopPicker}
          roots={roots}
          compact={compact}
          onSend={onSend}
        />
      ) : null}
    </div>
  )
}
