import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useShallow } from '@/store/shallow'
import { AGENT_SESSION_MCP_RUNTIME_CAPABILITY } from '../../../../shared/agent-session/capabilities/agent-session-runtime-capabilities'
import { createStructuredAgentSessionOperationId } from '../../../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { isWorktreeRetiredByRemoval } from '../../../../shared/worktree/removal/removal-visibility'
import {
  canonicalHostIdForKnownWorktree,
  resolveVerifiedInlineChatHostId
} from '@/components/editor/agent-selection/inline-chat-selection-host-verification'
import {
  normalizeInlineChatWorktreeSelector,
  resolveInlineChatRpcTarget
} from '@/runtime/inline-chat/inline-chat-rpc-target'
import { useHostStructuredAgent } from '@/runtime/native-chat/agent-catalogs/use-host-structured-agent'
import { useStructuredAgentSessionHostCapabilityState } from '@/runtime/native-chat/host-capabilities/structured-agent-session-host-capability'
import {
  getRuntimeEnvironmentRegistration,
  onRuntimeEnvironmentRevisionsPublished,
  resolveContinuedRuntimeEnvironmentRevision,
  type RuntimeEnvironmentRegistration
} from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { useAppStore } from '@/store'
import { appStoreActions } from '@/store/actions'
import { useAppStoreEntry, useAppStoreKey, useAppStoreKeyWhen } from '@/store/use-app-store-keys'
import type { InlineChatEligibilityStoreState } from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import { useScopedEditorDraftsForFile } from './use-inline-chat-host-support'
export { useInlineChatHostSupport } from './use-inline-chat-host-support'
import type {
  InlineChatFloatingWindowState,
  InlineChatRememberedFileWindow
} from '@/store/slices/inline-chat/store-types'
import type { AppState } from '@/store/types'
import type { InlineChatDrawerControllerParams } from './drawer-types'

export function inlineChatOperationId(): string {
  return createStructuredAgentSessionOperationId(createNonSecureContextUuid)
}

export function isInlineChatCurrent(win: InlineChatFloatingWindowState): boolean {
  const state = useAppStore.getState()
  const active = state.inlineChatFloatingWindow
  return (
    active !== null &&
    win.fileId === active.fileId &&
    win.composerId === active.composerId &&
    inlineChatBoundaryKey(active) === inlineChatBoundaryKey(win) &&
    inlineChatWorkspacePath(state, active) !== null
  )
}

export function inlineChatBoundaryKey(win: InlineChatRememberedFileWindow): string {
  return JSON.stringify([
    win.hostId,
    win.worktree,
    win.mode,
    win.mode === 'thread' && Boolean(win.historyOnly),
    win.mode === 'draft' ? win.draftId : win.sessionId
  ])
}

export function inlineChatWorkspacePath(
  state: AppState,
  win: InlineChatFloatingWindowState
): string | null {
  const target = resolveInlineChatRpcTarget(win.hostId)
  if (!target || normalizeInlineChatWorktreeSelector(win.worktreeId) !== win.worktree) {
    return null
  }
  const file =
    win.fileId === null
      ? null
      : state.openFiles.find(
          (entry) => entry.id === win.fileId && entry.worktreeId === win.worktreeId
        )
  if (win.fileId !== null && !file) {
    return null
  }
  const host = resolveVerifiedInlineChatHostId(
    state,
    win.worktreeId,
    file ?? {
      runtimeEnvironmentId: target.kind === 'environment' ? target.environmentId : null
    }
  )
  if (host !== win.hostId) {
    return null
  }
  const workspace = state.getKnownWorktreeById(win.worktreeId, host)
  return workspace &&
    canonicalHostIdForKnownWorktree(workspace) === host &&
    !isWorktreeRetiredByRemoval(workspace)
    ? workspace.path || null
    : null
}

export function useInlineChatProjectionPairing(
  hostId: InlineChatDrawerControllerParams['hostId'],
  fileId: string | null | undefined
): number | null | undefined {
  const target = resolveInlineChatRpcTarget(hostId)
  const environmentId = target?.kind === 'environment' ? target.environmentId : null
  const initial = useRef<{
    environmentId: string
    fileId: string
    registration: RuntimeEnvironmentRegistration
  } | null>(null)
  const registration = useSyncExternalStore(onRuntimeEnvironmentRevisionsPublished, () => {
    if (!environmentId || !fileId) {
      return undefined
    }
    const current = getRuntimeEnvironmentRegistration(environmentId)
    const before = initial.current
    if (
      !current ||
      before?.environmentId !== environmentId ||
      before.fileId !== fileId ||
      before.registration === current
    ) {
      return current
    }
    const from = before.registration.revision
    return from !== current.revision &&
      resolveContinuedRuntimeEnvironmentRevision(environmentId, from) === current.revision
      ? current
      : undefined
  })
  useLayoutEffect(() => {
    if (registration && environmentId && fileId) {
      initial.current = { environmentId, fileId, registration }
    }
  }, [environmentId, fileId, registration])
  return environmentId ? (registration?.revision ?? null) : undefined
}

export function useInlineChatCommandSupport(target: RuntimeClientTarget, agent: string) {
  const registered = useHostStructuredAgent(target, agent)
  const remoteMcp = useStructuredAgentSessionHostCapabilityState(
    target.kind === 'local' ? null : target,
    AGENT_SESSION_MCP_RUNTIME_CAPABILITY
  )
  const opensMcp =
    registered?.capabilities.mcpServers === true &&
    (target.kind === 'local' || remoteMcp === 'supported')
  return { registered, opensMcp }
}

const EMPTY_OPEN_FILES: InlineChatEligibilityStoreState['openFiles'] = []
const EMPTY_RESOLUTIONS: InlineChatEligibilityStoreState['inlineChatFileResolutions'] = {}

/** Shared host/workspace store snapshot for inline-chat eligibility checks without whole hot-map subscriptions. */
export function useInlineChatEligibilityStoreState(args: {
  readonly enabled: boolean
  readonly worktreeId?: string | null
  readonly fileId?: string | null
  readonly relativePath?: string | null
}): {
  readonly state: InlineChatEligibilityStoreState
  readonly openFile: InlineChatEligibilityStoreState['openFiles'][number] | null
  readonly gitStatusEntries: AppState['gitStatusByWorktree'][string] | undefined
} {
  const { enabled, worktreeId, fileId, relativePath } = args
  const openFile = useAppStoreKeyWhen(
    Boolean(enabled && fileId),
    'openFiles',
    (files) => files.find((f) => f.id === fileId) ?? null,
    null
  )
  const scopedOpenFiles = useAppStoreKeyWhen(
    Boolean(enabled && !fileId),
    'openFiles',
    useShallow((files) => {
      if (!worktreeId) {
        return files
      }
      const matched = files.filter((f) => f.worktreeId === worktreeId)
      return matched.length > 0 ? matched : EMPTY_OPEN_FILES
    }),
    EMPTY_OPEN_FILES
  )
  const draftOwnerFile =
    openFile ??
    (enabled && !fileId && relativePath
      ? (scopedOpenFiles.find((f) => f.relativePath === relativePath) ?? null)
      : null)
  const hasDraftOwner = Boolean(enabled && draftOwnerFile)
  const editorDrafts = useScopedEditorDraftsForFile(enabled, draftOwnerFile)
  const editorBufferIdOf = useAppStoreKeyWhen(
    hasDraftOwner,
    'editorBufferIdOf',
    (v) => v,
    undefined
  )
  const editorBufferViews = useAppStoreKeyWhen(
    hasDraftOwner,
    'editorBufferViews',
    (v) => v,
    undefined
  )
  const scopedWorktreeId = enabled && worktreeId ? worktreeId : null
  const gitStatusEntries = useAppStoreEntry('gitStatusByWorktree', scopedWorktreeId)
  const gitStatusHead = useAppStoreEntry('gitStatusHeadByWorktree', scopedWorktreeId)
  const gitBranchCompareSummary = useAppStoreEntry(
    'gitBranchCompareSummaryByWorktree',
    scopedWorktreeId
  )
  const repos = useAppStoreKey('repos')
  const worktreesByRepo = useAppStoreKey('worktreesByRepo')
  const detectedWorktreesByRepo = useAppStoreKey('detectedWorktreesByRepo')
  const folderWorkspaces = useAppStoreKey('folderWorkspaces')
  const projectGroups = useAppStoreKey('projectGroups')
  const runtimeEnvironments = useAppStoreKey('runtimeEnvironments')
  const runtimeEnvironmentCatalogHydrated = useAppStoreKey('runtimeEnvironmentCatalogHydrated')
  const removedRuntimeEnvironmentIds = useAppStoreKey('removedRuntimeEnvironmentIds')
  const getKnownWorktreeById = appStoreActions.getKnownWorktreeById
  const capabilitiesByHost = useAppStoreKey('inlineChatCapabilitiesByHost')
  const openFiles = fileId ? (openFile ? [openFile] : EMPTY_OPEN_FILES) : scopedOpenFiles
  const activeFileId = openFile?.id ?? null

  return {
    openFile,
    gitStatusEntries,
    state: {
      gitStatusHeadByWorktree:
        worktreeId && gitStatusHead !== undefined ? { [worktreeId]: gitStatusHead } : {},
      gitBranchCompareSummaryByWorktree:
        worktreeId && gitBranchCompareSummary !== undefined
          ? { [worktreeId]: gitBranchCompareSummary }
          : {},
      openFiles,
      activeFileId,
      ...(draftOwnerFile ? { editorDrafts, editorBufferIdOf, editorBufferViews } : {}),
      repos,
      worktreesByRepo,
      detectedWorktreesByRepo,
      projectGroups,
      folderWorkspaces,
      runtimeEnvironments,
      runtimeEnvironmentCatalogHydrated,
      removedRuntimeEnvironmentIds,
      getKnownWorktreeById,
      inlineChatCapabilitiesByHost: capabilitiesByHost,
      inlineChatFileResolutions: EMPTY_RESOLUTIONS
    }
  }
}
