import { useCallback, useMemo, useState } from 'react'
import type { z } from 'zod'
import { workspaceKindForWorktreeId } from '../../../../shared/agent-launch/contracts/workspace-launch-kind'
import type { AgentChatPermissionMode } from '../../../../shared/agent-launch/permissions/agent-chat-permission-mode'
import {
  agentChatPermissionModes,
  isNativeChatAgent,
  type NativeChatAgent
} from '../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import { keptSetupCatalog } from '../../../../shared/agent-launch/picker/agent-launch-kept-setup-catalog'
import type {
  AgentPickerDraft,
  AgentPickerEntry
} from '../../../../shared/agent-launch/picker/agent-launch-picker'
import { AgentSessionSelectionSchema } from '../../../../shared/agent-session/options/protocol/agent-session-execution-options'
import { botLaunchFromChoices } from '../../../../shared/bots/bot-launch'
import { parseExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { AgentLaunchPicker } from '@/components/agent/AgentLaunchPicker'
import { useAgentPickerDraftScope } from '@/components/agent/agent-launch-picker-drafts'
import type { NewTabAgentMenuModel } from '@/components/agent/launch-menu/new-tab-agent-menu-model'
import { useAgentMenuObservation } from '@/components/agent/launch-menu/use-new-tab-agent-menu-rows'
import { useAgentLaunchPickerInventory } from '@/components/agent/use-agent-launch-picker-inventory'
import { usePortalContainer } from '@/components/ui/portal-container-context'
import { useAgentDetectionTargetForWorktree } from '@/lib/agent-session/launch/inventory/useAgentDetectionTarget'
import type { AgentDetectionTarget } from '@/lib/agent-session/launch/inventory/useDetectedAgents'
import type { ProspectiveWorkspace } from '@/lib/agent-session/launch/routing/agent-launch-route-input'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import type {
  InlineChatComposerState,
  InlineChatFloatingWindowState
} from '@/store/slices/inline-chat/store-types'

export function inlineChatDraftSelection(
  input: Pick<InlineChatComposerState, 'model' | 'options'>
): z.infer<typeof AgentSessionSelectionSchema> | undefined {
  const candidate = { ...input.options, ...(input.model ? { model: input.model } : {}) }
  if (!Object.keys(candidate).length) {
    return undefined
  }
  const parsed = AgentSessionSelectionSchema.safeParse(candidate)
  return parsed.success ? parsed.data : undefined
}

export function nextInlineChatPermissionForAgent(
  nextAgent: NativeChatAgent,
  currentPermission: AgentChatPermissionMode
): AgentChatPermissionMode {
  const modes = agentChatPermissionModes(nextAgent)?.modes
  if (!modes?.length) {
    return 'ask'
  }
  return modes.includes(currentPermission)
    ? currentPermission
    : modes.includes('ask')
      ? 'ask'
      : modes[0]
}

export function InlineChatDraftAgentPicker({
  win,
  agent,
  agents,
  target,
  runtimeId,
  input,
  disabled,
  onChange
}: {
  win: InlineChatFloatingWindowState
  agent: NativeChatAgent
  agents: readonly NativeChatAgent[]
  target: RuntimeClientTarget
  runtimeId: string | null | undefined
  input: InlineChatComposerState
  disabled: boolean
  onChange: (patch: Partial<InlineChatComposerState>) => void
}): React.JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false)
  const [catalogAgent, setCatalogAgent] = useState<AgentPickerEntry['agent']>()
  const portalContainer = usePortalContainer()
  const desktopSettings = useAppStoreKey('settings')
  const worktreeTarget = useAgentDetectionTargetForWorktree(win.worktreeId)
  const workspace = useMemo<ProspectiveWorkspace>(
    () => ({
      kind: workspaceKindForWorktreeId(win.worktreeId),
      worktreeId: win.worktreeId,
      executionHostId: win.hostId
    }),
    [win.hostId, win.worktreeId]
  )
  const host = parseExecutionHostId(win.hostId)
  const detectionTarget = useMemo<AgentDetectionTarget | undefined>(() => {
    if (host?.kind === 'runtime') {
      return { kind: 'runtime', environmentId: host.environmentId, worktreeId: win.worktreeId }
    }
    if (host?.kind === 'ssh') {
      return { kind: 'ssh', connectionId: host.targetId }
    }
    return worktreeTarget ?? { kind: 'local', worktreeId: win.worktreeId }
  }, [host, win.worktreeId, worktreeTarget])
  const observation = useAgentMenuObservation({ workspace }, menuOpen, detectionTarget)
  const model = useMemo<NewTabAgentMenuModel>(
    () => ({
      ...(observation.model.state === 'settled'
        ? {
            ...observation.model,
            pickerContext: observation.model.pickerContext
              ? {
                  ...observation.model.pickerContext,
                  workspace,
                  executionHostId: win.hostId,
                  ...(runtimeId !== undefined ? { runtimeId } : {})
                }
              : undefined
          }
        : {
            state: 'settled' as const,
            detection: observation.detection,
            defaultTuiAgent: desktopSettings?.defaultTuiAgent,
            pickerContext: {
              workspace,
              executionHostId: win.hostId,
              runtimeId: runtimeId ?? null,
              settings: target.kind === 'local' ? desktopSettings : null,
              key: observation.contextKey
            }
          }),
      rows: agents.map((id) => ({
        kind: 'chat' as const,
        agent: id,
        executionHostId: win.hostId
      }))
    }),
    [
      agents,
      desktopSettings,
      observation.contextKey,
      observation.detection,
      observation.model,
      runtimeId,
      target.kind,
      win.hostId,
      workspace
    ]
  )
  const observed = useAgentLaunchPickerInventory(
    win.worktreeId,
    model,
    menuOpen,
    catalogAgent ?? agent
  )
  const entries = useMemo(
    () =>
      observed
        .filter(
          (entry) =>
            entry.surfaces.includes('chat') &&
            isNativeChatAgent(entry.agent) &&
            agents.includes(entry.agent)
        )
        .map((entry): AgentPickerEntry => ({
          ...entry,
          catalog: keptSetupCatalog(entry.agent, entry.catalog),
          surfaces: ['chat'],
          defaultSurface: 'chat',
          arguments: '',
          keptSetup: {}
        })),
    [agents, observed]
  )
  const draftForEntry = useCallback(
    (entry: AgentPickerEntry): AgentPickerDraft => {
      const own = entry.agent === agent
      return {
        agent: entry.agent,
        surface: 'chat',
        choices: {
          ...(own && input.model ? { model: input.model } : {}),
          options: own ? { ...input.options } : {}
        },
        ...(own && input.delegated?.length ? { delegated: input.delegated } : {})
      }
    },
    [agent, input.delegated, input.model, input.options]
  )
  const draftScope = useAgentPickerDraftScope(
    JSON.stringify([
      win.hostId,
      win.worktreeId,
      win.composerId,
      win.mode === 'draft' ? win.draftId : win.sessionId
    ])
  )
  return (
    <AgentLaunchPicker
      inline
      align="start"
      selectAgentOnTab
      portalContainer={portalContainer}
      worktreeId={win.worktreeId}
      model={model}
      entries={entries}
      agent={agent}
      draftScope={draftScope}
      draftForEntry={draftForEntry}
      disabled={disabled}
      onOpenChange={setMenuOpen}
      onCatalogOpen={setCatalogAgent}
      onPick={(pickedAgent, pickedDraft) => {
        if (!isNativeChatAgent(pickedAgent)) {
          return
        }
        const permission = nextInlineChatPermissionForAgent(pickedAgent, input.permission)
        if (pickedDraft) {
          const launch = botLaunchFromChoices(pickedDraft.choices)
          onChange({
            agent: pickedAgent,
            model: launch?.model,
            options: launch?.options,
            delegated: pickedDraft.delegated?.length ? pickedDraft.delegated : undefined,
            permission
          })
        } else if (pickedAgent !== agent) {
          onChange({
            agent: pickedAgent,
            model: undefined,
            options: undefined,
            delegated: undefined,
            permission
          })
        }
      }}
    />
  )
}
