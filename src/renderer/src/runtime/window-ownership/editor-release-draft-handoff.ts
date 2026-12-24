import type { AppState } from '@/store/types'
import {
  canonicalExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { getDiskBaselineSignature } from '../../../../shared/file-write/disk-baseline-signature'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../../shared/window-ownership/window-claims'
import type { ReleaseEditorDraftEntry } from '../../../../shared/window-ownership/window-ownership-contracts'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity
} from '../../../../shared/worktree/host-qualified-identity'
import type { Tab } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { editorTabFile } from '../../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import { desktopEditorEntityId } from '../../../../shared/workspace-layout/published-layout/server-layout-ids'
import { hasPendingEntityTab } from '../workspace-layout/intents/layout-owner-pending-tabs'
import type { ServerLayoutApplyRoute } from '../workspace-layout/server/server-layout-apply-routes'
import {
  hasUnsavedEditorView,
  type EditorReleaseScope
} from '@/store/slices/editor/tabs/editor-preview-protection'
import { resolveLayoutAuthority } from '../workspace-layout/commands/editor-layout-authority'
import { hasPendingEditorBufferChange } from '@/components/editor/save/flush/editor-pending-flush'
import { canAutoSaveOpenFile } from '@/components/editor/autosave/editor-autosave'
import {
  getOpenFileExecutionHostId,
  hasOpenFileExecutionHostEvidence
} from '@/lib/workspace/ownership/unified-tab-host-ownership'
import type { OpenFile } from '@/store/slices/editor/types/open-file'

export const draftResourceKey = (
  environmentId: string | null,
  executionHostId: ExecutionHostId,
  worktreeId: string,
  filePath: string,
  mode: 'edit' | 'diff' = 'edit'
) => {
  const host = canonicalExecutionHostId(executionHostId) ?? executionHostId
  return `${environmentId ?? ''}\0${host}\0${worktreeId}\0${filePath}\0${mode}`
}

const physicalFileKey = (
  environmentId: string | null,
  executionHostId: ExecutionHostId,
  worktreeId: string,
  filePath: string
) => {
  const host = canonicalExecutionHostId(executionHostId) ?? executionHostId
  return `${environmentId ?? ''}\0${host}\0${worktreeId}\0${filePath}`
}

export type BuildReleaseEditorDraftsResult =
  | {
      readonly ok: true
      readonly entries: readonly ReleaseEditorDraftEntry[]
      readonly pureClientEnvIds: readonly string[]
    }
  | { readonly ok: false; readonly reason: string }

export function isCleanBaselineMatch(file: OpenFile, text: string | undefined): boolean {
  return (
    !file.isDirty &&
    text !== undefined &&
    file.lastKnownDiskSignature !== undefined &&
    file.lastKnownDiskSignature === getDiskBaselineSignature(text)
  )
}

// Last-seen hydration marks server files as mirrors even after this window receives their live frame.
function ownsPublishedEdit(route: ServerLayoutApplyRoute, tab: Tab, file: OpenFile): boolean {
  const { environmentId, editorServer } = route
  if (
    editorServer?.environmentId !== environmentId ||
    file.runtimeEnvironmentId !== environmentId ||
    tab.executionHostId !== toRuntimeExecutionHostId(environmentId) ||
    file.mode !== 'edit' ||
    tab.contentType !== 'editor' ||
    hasPendingEntityTab(tab.worktreeId, file.id)
  ) {
    return false
  }
  const layout = route.serverLayout?.()
  const id = route.serverTabId(tab.id)
  if (!layout || layout.worktreeId !== tab.worktreeId || !id) {
    return false
  }
  const published = layout.tabs.find((entry) => entry.id === id)
  if (
    published?.kind !== 'editor' ||
    !layout.groups.some((group) => group.id === tab.groupId && group.tabIds.includes(id)) ||
    desktopEditorEntityId(published.entityId, layout, environmentId) !== file.id
  ) {
    return false
  }
  const record = editorTabFile(layout, published.entityId)
  return record?.filePath === file.filePath && !record.readOnly
}

/** Build exact departing dirty/clean editor draft entries for desktop acceptance before release. */
export function buildReleaseEditorDraftsFromTabs(params: {
  readonly state: AppState
  readonly scope: EditorReleaseScope
  readonly workspaces: readonly WorkspaceIdentity[]
  readonly tabs: readonly Tab[]
  readonly writableOk: boolean
}): BuildReleaseEditorDraftsResult {
  const { state, scope, workspaces, tabs, writableOk } = params
  if (!writableOk) {
    return { ok: false, reason: 'split_sibling_view' }
  }
  const identityByWorkspaceKey = new Map<string, WorkspaceIdentity>()
  for (const ws of workspaces) {
    identityByWorkspaceKey.set(ws.includes('|') ? getWorktreeIdFromHostIdentity(ws) : ws, ws)
  }
  const byResource = new Map<
    string,
    { entry: ReleaseEditorDraftEntry; bufferId?: string; tabIds: string[] }
  >()
  const dirtyByPhysicalFile = new Map<
    string,
    { readonly content: string; readonly diskSignature?: string }
  >()
  const pureClientEnvIds = new Set<string>()
  const coveredFileIds = new Set<string>()

  for (const tab of tabs) {
    const file = state.openFiles.find((entry) => entry.id === tab.entityId)
    if (!file) {
      return { ok: false, reason: 'missing_open_file' }
    }
    if (!canAutoSaveOpenFile(file)) {
      continue
    }
    coveredFileIds.add(file.id)
    const text = state.editorDrafts?.[file.id]
    const isDirty = hasUnsavedEditorView(state, file) && !isCleanBaselineMatch(file, text)
    if (isDirty) {
      if (text === undefined || hasPendingEditorBufferChange(state, file.id)) {
        return { ok: false, reason: 'unflushed_editor_draft' }
      }
      if (file.worktreeId !== tab.worktreeId) {
        return { ok: false, reason: 'cross_workspace_dirty_file' }
      }
      if (file.pendingOwnerMigration || state.editorBufferDetached?.[file.id]) {
        return { ok: false, reason: 'untransferable_dirty_state' }
      }
    } else if (file.worktreeId !== tab.worktreeId) {
      continue
    }
    const authority = resolveLayoutAuthority(state, tab.worktreeId, file)
    if (
      isDirty &&
      file.mirroredFromRuntimeSession &&
      (authority.kind !== 'server' || !ownsPublishedEdit(authority.route, tab, file))
    ) {
      return { ok: false, reason: 'untransferable_dirty_state' }
    }
    if (authority.kind === 'unavailable') {
      if (isDirty) {
        return { ok: false, reason: 'authority_unavailable' }
      }
      continue
    }
    const environmentId =
      authority.kind === 'server'
        ? authority.route.environmentId
        : authority.kind === 'legacyMirror'
          ? (file.runtimeEnvironmentId ?? null)
          : null
    if ((file.runtimeEnvironmentId ?? null) !== environmentId) {
      if (isDirty) {
        return { ok: false, reason: 'environment_mismatch' }
      }
      continue
    }
    if (authority.kind === 'server' && environmentId) {
      pureClientEnvIds.add(environmentId)
    }
    const workspaceIdentity =
      identityByWorkspaceKey.get(tab.worktreeId) ??
      workspaceIdentityOf(
        environmentId ? toRuntimeExecutionHostId(environmentId) : LOCAL_EXECUTION_HOST_ID,
        tab.worktreeId
      )
    const wsHostId =
      canonicalExecutionHostId(
        getExecutionHostIdFromWorktreeHostIdentity(workspaceIdentity) ?? LOCAL_EXECUTION_HOST_ID
      ) ?? LOCAL_EXECUTION_HOST_ID
    const tabHostId = tab.executionHostId
      ? (canonicalExecutionHostId(tab.executionHostId) ?? tab.executionHostId)
      : undefined
    const fileHostId =
      canonicalExecutionHostId(getOpenFileExecutionHostId(file)) ?? getOpenFileExecutionHostId(file)
    const hasFileHost = hasOpenFileExecutionHostEvidence(file)
    if (isDirty) {
      if (
        (hasFileHost && tabHostId && fileHostId !== tabHostId) ||
        (tabHostId && tabHostId !== wsHostId) ||
        (hasFileHost && fileHostId !== wsHostId)
      ) {
        return { ok: false, reason: 'host_provenance_mismatch' }
      }
    }
    const executionHostId = hasFileHost ? fileHostId : (tabHostId ?? wsHostId)
    const mode: 'edit' | 'diff' = file.mode === 'diff' ? 'diff' : 'edit'
    const { worktreeId, filePath } = file
    const resourceKey = draftResourceKey(environmentId, executionHostId, worktreeId, filePath, mode)
    const bufferId = state.editorBufferIdOf?.[file.id]
    if (isDirty) {
      const physKey = physicalFileKey(environmentId, executionHostId, worktreeId, filePath)
      const prevDirty = dirtyByPhysicalFile.get(physKey)
      if (
        prevDirty &&
        (prevDirty.content !== text! || prevDirty.diskSignature !== file.lastKnownDiskSignature)
      ) {
        return { ok: false, reason: 'divergent_related_views' }
      }
      if (!prevDirty) {
        dirtyByPhysicalFile.set(physKey, {
          content: text!,
          diskSignature: file.lastKnownDiskSignature
        })
      }
    }
    const base = {
      authority: authority.kind,
      workspaceIdentity,
      worktreeId,
      environmentId,
      executionHostId,
      ...(file.externalSshTargetId !== undefined
        ? { externalSshTargetId: file.externalSshTargetId }
        : {}),
      filePath,
      mode,
      tabIds: [tab.id]
    }
    const nextEntry: ReleaseEditorDraftEntry = isDirty
      ? {
          ...base,
          kind: 'dirty',
          relativePath: file.relativePath,
          language: file.language,
          dirtyDraftContent: text!,
          ...(file.lastKnownDiskSignature !== undefined
            ? { lastKnownDiskSignature: file.lastKnownDiskSignature }
            : {}),
          ...(file.isPreview ? { isPreview: true } : {})
        }
      : { ...base, kind: 'clean' }
    const existing = byResource.get(resourceKey)
    if (!existing) {
      byResource.set(resourceKey, { entry: nextEntry, bufferId, tabIds: [tab.id] })
      continue
    }
    if (existing.entry.kind !== nextEntry.kind) {
      if (!bufferId || existing.bufferId !== bufferId) {
        return { ok: false, reason: 'divergent_related_views' }
      }
      if (nextEntry.kind === 'dirty') {
        existing.entry = nextEntry
      }
    } else if (existing.entry.kind === 'dirty' && nextEntry.kind === 'dirty') {
      if (
        existing.entry.dirtyDraftContent !== nextEntry.dirtyDraftContent ||
        existing.entry.lastKnownDiskSignature !== nextEntry.lastKnownDiskSignature
      ) {
        return { ok: false, reason: 'divergent_related_views' }
      }
    }
    if (!existing.tabIds.includes(tab.id)) {
      existing.tabIds.push(tab.id)
    }
  }
  if (!scope.tabIds?.length && !scope.groupIds?.length) {
    for (const file of state.openFiles) {
      if (
        !scope.keys.has(file.worktreeId) ||
        coveredFileIds.has(file.id) ||
        !canAutoSaveOpenFile(file)
      ) {
        continue
      }
      const text = state.editorDrafts?.[file.id]
      if (hasUnsavedEditorView(state, file) && !isCleanBaselineMatch(file, text)) {
        return { ok: false, reason: 'unshown_dirty_open_file' }
      }
    }
  }
  return {
    ok: true,
    entries: [...byResource.values()].map(({ entry, tabIds }) => ({ ...entry, tabIds })),
    pureClientEnvIds: [...pureClientEnvIds]
  }
}
