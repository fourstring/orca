import {
  canonicalExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  toRuntimeExecutionHostId,
  toSshExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import type {
  AcceptReleaseDraftsRequest,
  AcceptReleaseDraftsResult,
  ConfirmDraftAdoptionEntry,
  ConfirmDraftAdoptionResult,
  ReleaseEditorDraftEntry
} from '../../../shared/window-ownership/window-ownership-contracts'
import { pureClientDraftTabKey } from '../../../shared/workspace-session/pure-client-desktop-overlay'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity
} from '../../../shared/worktree/host-qualified-identity'
import { editorTabFile } from '../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type {
  LayoutTab,
  WorkspaceLayout
} from '../../../shared/workspace-layout/workspace-layout-model'
import { ownerOfTab } from './window-group-ownership'
import type { WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipState } from './window-ownership-state'
import type { ActiveDraftHandoff, StagedDraftRelease } from './window-draft-handoff-resolve'

export function draftResourceKeyOf(
  environmentId: string | null,
  executionHostId: ExecutionHostId,
  worktreeId: string,
  filePath: string,
  mode: 'edit' | 'diff'
): string {
  const host = canonicalExecutionHostId(executionHostId) ?? executionHostId
  return `${environmentId ?? ''}\0${host}\0${worktreeId}\0${filePath}\0${mode}`
}

function executionHostOfLayoutFile(
  file: {
    readonly runtimeEnvironmentId?: string | null
    readonly externalSshTargetId?: string | null
  },
  wsHostId: ExecutionHostId
): ExecutionHostId {
  if (file.runtimeEnvironmentId) {
    return toRuntimeExecutionHostId(file.runtimeEnvironmentId)
  }
  if (file.externalSshTargetId) {
    return toSshExecutionHostId(file.externalSshTargetId)
  }
  return canonicalExecutionHostId(wsHostId) ?? LOCAL_EXECUTION_HOST_ID
}

export type TabMatchSpec = {
  readonly filePath: string
  readonly executionHostId: ExecutionHostId
  readonly externalSshTargetId?: string | null
  readonly mode?: 'edit' | 'diff'
}

export function isWritableTabForSpec(
  layout: WorkspaceLayout,
  tab: LayoutTab,
  spec: TabMatchSpec,
  wsHostId: ExecutionHostId
): boolean {
  const wantHost = canonicalExecutionHostId(spec.executionHostId) ?? spec.executionHostId
  if (tab.kind === 'editor') {
    if (spec.mode === 'diff') {
      return false
    }
    const file = editorTabFile(layout, tab.entityId)
    if (!file || file.readOnly === true || file.filePath !== spec.filePath) {
      return false
    }
    if (
      spec.externalSshTargetId !== undefined &&
      (file.externalSshTargetId ?? null) !== (spec.externalSshTargetId ?? null) &&
      parseExecutionHostId(wsHostId)?.kind !== 'ssh'
    ) {
      return false
    }
    return executionHostOfLayoutFile(file, wsHostId) === wantHost
  }
  if (tab.kind === 'diff') {
    if (spec.mode === 'edit') {
      return false
    }
    const ev = layout.editorViews?.[tab.id]
    if (
      !ev ||
      ev.view.mode !== 'diff' ||
      ev.view.diffSource !== 'unstaged' ||
      ev.file.readOnly === true ||
      ev.file.filePath !== spec.filePath ||
      (ev.file.worktreeId !== undefined && ev.file.worktreeId !== layout.worktreeId)
    ) {
      return false
    }
    return executionHostOfLayoutFile(ev.file, wsHostId) === wantHost
  }
  return false
}

export function validateReleaseDraftEntries(
  windowKey: string,
  release: StagedDraftRelease,
  entries: AcceptReleaseDraftsRequest['entries'],
  state: WindowOwnershipState,
  ports: WindowOwnershipPorts
):
  | { readonly ok: true; readonly staged: Map<string, ReleaseEditorDraftEntry> }
  | Extract<AcceptReleaseDraftsResult, { ok: false }> {
  const nextStaged = new Map<string, ReleaseEditorDraftEntry>()
  const draftPort = ports.layout.editorDrafts
  for (const entry of entries) {
    if (!entry.worktreeId || !entry.filePath) {
      return { ok: false, reason: 'invalid_draft_entry' }
    }
    const ws = entry.workspaceIdentity
    if (getWorktreeIdFromHostIdentity(ws) !== entry.worktreeId || !release.workspaces.has(ws)) {
      return { ok: false, reason: 'workspace_out_of_scope' }
    }
    if (release.tabIds) {
      if (entry.tabIds.length === 0 || entry.tabIds.some((id) => !release.tabIds!.has(id))) {
        return { ok: false, reason: 'tab_out_of_scope' }
      }
    }
    const resourceKey = draftResourceKeyOf(
      entry.environmentId,
      entry.executionHostId,
      entry.worktreeId,
      entry.filePath,
      entry.mode
    )
    if (nextStaged.has(resourceKey)) {
      return { ok: false, reason: 'conflicting_draft_entries' }
    }
    const wsHostId = getExecutionHostIdFromWorktreeHostIdentity(ws) ?? LOCAL_EXECUTION_HOST_ID
    const parsedHost = parseExecutionHostId(wsHostId)
    const parsedEntryHost = parseExecutionHostId(entry.executionHostId)
    if (!parsedEntryHost) {
      return { ok: false, reason: 'invalid_draft_entry' }
    }
    if (entry.authority === 'server') {
      if (
        parsedHost?.kind !== 'runtime' ||
        entry.environmentId !== parsedHost.environmentId ||
        parsedEntryHost.kind !== 'runtime' ||
        parsedEntryHost.environmentId !== parsedHost.environmentId ||
        !draftPort?.isPureClientEnvironment(parsedHost.environmentId)
      ) {
        return { ok: false, reason: 'authority_mismatch' }
      }
    } else if (entry.authority === 'legacyMirror') {
      if (
        parsedHost?.kind !== 'runtime' ||
        entry.environmentId !== parsedHost.environmentId ||
        parsedEntryHost.kind !== 'runtime' ||
        parsedEntryHost.environmentId !== parsedHost.environmentId ||
        draftPort?.isPureClientEnvironment(parsedHost.environmentId)
      ) {
        return { ok: false, reason: 'authority_mismatch' }
      }
      if (entry.kind === 'dirty') {
        if (entry.mode === 'diff') {
          return { ok: false, reason: 'legacy_mirror_diff_unsupported' }
        }
        if (draftPort?.readLegacyMirrorDraft) {
          const stored = draftPort.readLegacyMirrorDraft(
            parsedHost.environmentId,
            entry.worktreeId,
            entry.filePath
          )
          if (
            !stored ||
            stored.dirtyDraftContent !== entry.dirtyDraftContent ||
            stored.lastKnownDiskSignature !== entry.lastKnownDiskSignature
          ) {
            return { ok: false, reason: 'legacy_mirror_draft_unverified' }
          }
        }
      }
    } else if (
      entry.environmentId !== null ||
      parsedHost?.kind === 'runtime' ||
      parsedEntryHost.kind === 'runtime'
    ) {
      return { ok: false, reason: 'authority_mismatch' }
    }

    const layout = state.readWorkspace(ws)
    if (layout) {
      if (entry.kind === 'dirty' && entry.tabIds.length === 0) {
        return { ok: false, reason: 'missing_tab_ownership' }
      }
      for (const tabId of entry.tabIds) {
        const tab = layout.tabs.find((candidate) => candidate.id === tabId)
        if (
          !tab ||
          !isWritableTabForSpec(layout, tab, entry, wsHostId) ||
          ownerOfTab(state, () => layout, ws, tabId) !== windowKey
        ) {
          return { ok: false, reason: 'tab_not_owned_by_source' }
        }
      }
    }
    nextStaged.set(resourceKey, entry)
  }
  return { ok: true, staged: nextStaged }
}

export function confirmWindowDraftAdoption(params: {
  readonly handoffs: Map<string, Map<string, ActiveDraftHandoff>>
  readonly recentlyConfirmedTokens: ReadonlySet<string>
  readonly recordConfirmedToken: (token: string) => void
  readonly windowKey: string
  readonly entries: readonly ConfirmDraftAdoptionEntry[]
  readonly ports: WindowOwnershipPorts
}): ConfirmDraftAdoptionResult {
  const { handoffs, recentlyConfirmedTokens, recordConfirmedToken, windowKey, entries, ports } =
    params
  const localAdoptedByWorkspace = new Map<string, string[]>()
  const confirmedTokens: string[] = []
  for (const entry of entries) {
    if (recentlyConfirmedTokens.has(entry.token)) {
      confirmedTokens.push(entry.token)
      continue
    }
    const resourceKey = draftResourceKeyOf(
      entry.environmentId,
      entry.executionHostId,
      entry.worktreeId,
      entry.filePath,
      entry.mode
    )
    const byTarget = handoffs.get(resourceKey)
    const active = byTarget?.get(windowKey)
    if (!active || active.token !== entry.token) {
      continue
    }
    byTarget!.delete(windowKey)
    if (byTarget!.size === 0) {
      handoffs.delete(resourceKey)
    }
    recordConfirmedToken(entry.token)
    confirmedTokens.push(entry.token)
    if (
      (entry.disposition === 'saved' || entry.disposition === 'discarded') &&
      active.authority === 'server' &&
      active.environmentId
    ) {
      ports.layout.editorDrafts?.clearPureClientDraft(
        active.environmentId,
        windowKey,
        pureClientDraftTabKey(active.worktreeId, active.filePath, active.mode)
      )
    } else if (active.authority !== 'server') {
      const list = localAdoptedByWorkspace.get(active.worktreeId)
      if (list) {
        list.push(active.draftKey)
      } else {
        localAdoptedByWorkspace.set(active.worktreeId, [active.draftKey])
      }
    }
  }
  const noteLocal = ports.layout.editorDrafts?.noteLocalDraftAdopted
  if (noteLocal) {
    for (const [worktreeId, draftKeys] of localAdoptedByWorkspace) {
      noteLocal(windowKey, worktreeId, draftKeys)
    }
  }
  return { ok: true, confirmedTokens }
}
