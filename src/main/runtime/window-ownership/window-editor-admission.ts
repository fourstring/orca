import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import { randomUUID } from 'node:crypto'
import { resolveEditorRoute } from './window-editor-route'
import { executeSplitWorkspaceCommand } from './window-group-routing'
import {
  fileTabElsewhere,
  tabsPoppedOutWith
} from '../../../shared/window-ownership/window-group-layout-moves'
import {
  sameEditorResource,
  type DesktopEditorAdmission
} from '../../../shared/workspace-layout/editor-tabs/editor-resource-identity'
import { placement } from '../../../shared/workspace-layout/client-views/workspace-layout-client-command'
import { layoutGroupsVisibility } from '../../../shared/workspace-layout/client-views/workspace-layout-client-visibility'
import type { LayoutApplyReply } from '../../../shared/workspace-layout/workspace-layout-command-types'
import { getExecutionHostIdFromWorktreeHostIdentity } from '../../../shared/worktree/host-qualified-identity'
import type { SplitWorkspaceLayoutDeps } from './runtime-split-workspace-layout'
import { groupOfTab, shareOf } from './window-group-ownership'
import {
  ownerOfWorkspace,
  type GroupLayoutCommand,
  type GroupTransferContext
} from './window-group-commit'

export type EditorOpen = Extract<GroupLayoutCommand, { type: 'openEditorTab' }>
export type EditorAdmissionOptions = {
  policy: 'ordinary' | 'explicit' | 'recover'
  validate: () => boolean
  paired?: boolean
  implicitRoot?: boolean
}

export function admitClientEditor(
  deps: SplitWorkspaceLayoutDeps,
  command: EditorOpen,
  windowKey: string | undefined,
  desktop: DesktopEditorAdmission | undefined,
  apply: (command: EditorOpen) => Promise<LayoutApplyReply>
): Promise<LayoutApplyReply> {
  const route = resolveEditorRoute(deps, command, windowKey, desktop, apply)
  if (!route || !route.validate()) {
    return Promise.resolve({ ok: false, code: 'host_not_owned' })
  }
  if (windowKey === undefined) {
    return desktop ? Promise.resolve({ ok: false, code: 'host_not_owned' }) : apply(command)
  }
  return deps.ownership.groups.admitEditorOpen(route.ws, route.command, windowKey, route.apply, {
    validate: route.validate,
    policy: desktop?.recover ? 'recover' : 'ordinary',
    paired: route.paired,
    implicitRoot: desktop?.implicitRoot
  })
}

export async function admitEditorOpen(
  context: GroupTransferContext,
  ws: WorkspaceIdentity,
  command: EditorOpen,
  windowKey: string,
  apply: (command: EditorOpen) => Promise<LayoutApplyReply>,
  options: EditorAdmissionOptions
): Promise<LayoutApplyReply> {
  const { state, ports } = context
  const renderer = ports.windows.getRendererId?.(windowKey)
  while (state.isTransferring(ws)) {
    if (!(await state.waitForLayoutWrite(ws))) {
      return { ok: false, code: 'group_set_changed' }
    }
  }
  if (
    !options.validate() ||
    state.frozenForQuit ||
    state.closingWindows.has(windowKey) ||
    !ports.windows.isLive(windowKey) ||
    renderer !== ports.windows.getRendererId?.(windowKey)
  ) {
    return { ok: false, code: 'window_not_owned' }
  }
  const hostId = getExecutionHostIdFromWorktreeHostIdentity(ws)
  if (
    command.file &&
    command.view &&
    !sameEditorResource(command.file, command.view.file, hostId)
  ) {
    return { ok: false, code: 'invalid_params' }
  }
  const layout = state.readWorkspace(ws)
  const share = shareOf(state, state.readWorkspace, windowKey, ws)
  if (options.policy === 'recover' && share.kind === 'none' && layout) {
    const moved = fileTabElsewhere(layout, command, () => false, hostId)
    if (moved && groupOfTab(layout, moved)) {
      return { ok: true, result: { tabId: moved, editorDisposition: 'conflict' } }
    }
  }
  if (share.kind === 'none' || (!layout && share.kind !== 'all')) {
    return { ok: false, code: 'window_not_owned' }
  }
  let admitted = command
  if (layout) {
    const visible =
      share.kind === 'groups' ? layoutGroupsVisibility(layout, share.groupIds) : undefined
    const elsewhere = visible && fileTabElsewhere(layout, command, visible.tab, hostId)
    if (elsewhere) {
      const group = groupOfTab(layout, elsewhere)
      const holder =
        group && (state.appliedGroups.get(ws)?.get(group) ?? ownerOfWorkspace(state, ws))
      if (
        !holder ||
        holder === windowKey ||
        !ports.windows.isLive(holder) ||
        state.closingWindows.has(holder)
      ) {
        return { ok: false, code: 'group_set_changed' }
      }
      if (options.policy === 'ordinary') {
        if (!hostId) {
          return { ok: false, code: 'host_not_owned' }
        }
        ports.windows.revealEditor?.(holder, {
          worktreeId: command.workspace,
          tabId: elsewhere,
          executionHostId: hostId
        })
        ports.windows.focusWindow(holder, 'focus')
      }
      return {
        ok: true,
        result: {
          tabId: elsewhere,
          editorDisposition: options.policy === 'ordinary' ? 'redirected' : 'conflict'
        }
      }
    }
    const existing = layout.tabs.find((tab) => tab.id === command.tabId)
    if (
      existing &&
      (visible?.tab(existing) === false ||
        existing.entityId !== command.fileId ||
        existing.kind !== command.contentType ||
        !groupOfTab(layout, existing.id))
    ) {
      return { ok: false, code: 'tab_exists' }
    }
    if (options.policy === 'recover' && existing) {
      return { ok: true, result: { tabId: existing.id } }
    }
    if (!command.split && !existing) {
      const implicit = options.policy === 'ordinary' && options.implicitRoot
      const visibleGroups = layout.groups.filter((group) => visible?.group?.(group.id) !== false)
      const first = visibleGroups[0]
      if (
        first &&
        (!command.groupId || (implicit && visibleGroups.every((group) => !group.tabOrder.length)))
      ) {
        admitted = { ...command, groupId: first.id }
      } else if (
        first &&
        command.groupId &&
        !visibleGroups.some((group) => group.id === command.groupId)
      ) {
        return { ok: false, code: 'group_not_found' }
      }
    }
    if (visible) {
      const placed = placement(layout, admitted, visible, randomUUID)
      if (placed.type !== 'openEditorTab') {
        return { ok: false, code: 'group_not_found' }
      }
      if (options.policy === 'explicit' && command.groupId && command.groupId !== placed.groupId) {
        return { ok: false, code: 'group_not_found' }
      }
      const ownerEmpty = share.kind === 'groups' && !share.groupIds.size
      admitted = ownerEmpty && !options.paired ? { ...placed, split: undefined } : placed
    }
    const expected = admitted.expectedPreview
    if (expected) {
      const candidate = layout.tabs.find((tab) => tab.id === expected.tabId)
      const windowId = ports.windows.getWindowId?.(windowKey)
      const reports =
        windowId == null
          ? undefined
          : ports.layout.reportedEditorFiles?.(command.workspace, windowId)
      const siblings = new Set(tabsPoppedOutWith(layout, expected.tabId, hostId))
      if (
        !candidate ||
        candidate.entityId !== expected.entityId ||
        visible?.tab(candidate) === false ||
        expected.groupId !== admitted.groupId ||
        groupOfTab(layout, candidate.id) !== expected.groupId ||
        ports.layout
          .readWorkspaceTabOverview?.(ws)
          .some((tab) => siblings.has(tab.tabId) && tab.isDirty) ||
        layout.tabs.some(
          (tab) =>
            siblings.has(tab.id) &&
            (visible?.tab(tab) === false || reports?.[tab.entityId]?.isDirty)
        )
      ) {
        admitted = { ...admitted, preview: undefined, expectedPreview: undefined }
      }
    }
  }
  const anchor = admitted.split?.besideGroupId
  if (anchor && state.appliedGroups.get(ws)?.get(anchor) === windowKey) {
    return executeSplitWorkspaceCommand(context, ws, admitted, undefined, false, options.validate)
  }
  const unlock = state.lockLayoutWrite(ws)
  try {
    return await apply(admitted)
  } finally {
    unlock()
  }
}
