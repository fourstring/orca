import type { RuntimeHostStatusSnapshot } from '../../../shared/remote-runtime/host-status/runtime-host-status'
import {
  LAYOUT_ATOMIC_MOVE_TABS_CAPABILITY,
  LAYOUT_EMPTY_GROUPS_CAPABILITY,
  LAYOUT_GUARDED_PREVIEW_CAPABILITY,
  LAYOUT_INTENTS_RUNTIME_CAPABILITY,
  LAYOUT_REMOTE_CLIENT_CAPABILITY
} from '../../../shared/workspace-layout/published-layout/layout-intents-capability'
import type {
  LayoutApplyReply,
  LayoutCommand,
  LayoutCommandResult
} from '../../../shared/workspace-layout/workspace-layout-command-types'
import {
  serverEditorOpen,
  serverTabIdOf
} from '../../../shared/workspace-layout/published-layout/server-layout-ids'
import type { GroupLayoutCommand } from '../window-ownership/window-group-commit'
import type { RemoteServerLayoutCache } from './remote-server-layout-cache'
import type { RemoteServerLayoutTransport } from './remote-server-layout-types'
import type { RemoteServerUpstreamSession } from './remote-server-upstream-session'

export const APPLY_SEQ_WAIT_TIMEOUT_MS = 5_000

export function hasRemoteClientCapability(snapshot: RuntimeHostStatusSnapshot): boolean {
  if (snapshot.retired || snapshot.verification === 'blocked') {
    return false
  }
  const caps = snapshot.status?.capabilities
  return (
    Array.isArray(caps) &&
    caps.includes(LAYOUT_INTENTS_RUNTIME_CAPABILITY) &&
    caps.includes(LAYOUT_REMOTE_CLIENT_CAPABILITY)
  )
}

const hasLayoutCapability = (
  snapshot: RuntimeHostStatusSnapshot | null,
  capability: string
): boolean =>
  Boolean(
    snapshot &&
    hasRemoteClientCapability(snapshot) &&
    snapshot.status?.capabilities?.includes(capability)
  )

export const hasEmptyGroupsCapability = (snapshot: RuntimeHostStatusSnapshot | null): boolean =>
  hasLayoutCapability(snapshot, LAYOUT_EMPTY_GROUPS_CAPABILITY)

export const hasAtomicMoveTabsCapability = (snapshot: RuntimeHostStatusSnapshot | null): boolean =>
  hasLayoutCapability(snapshot, LAYOUT_ATOMIC_MOVE_TABS_CAPABILITY)

function isMalformedMoveTabs(command: Extract<GroupLayoutCommand, { type: 'moveTabs' }>): boolean {
  const folds = command.editorFolds
  return Boolean(
    (folds !== undefined && folds.length === 0) ||
    (command.moves.length === 0 && !folds?.length) ||
    (command.split && (!folds?.length || command.moves.length === 0))
  )
}

function trustedLiveSnapshot(
  session: RemoteServerUpstreamSession,
  transport: RemoteServerLayoutTransport
): RuntimeHostStatusSnapshot | null {
  const snapshot = transport.getStatus(session.environmentId)
  return snapshot &&
    hasRemoteClientCapability(snapshot) &&
    statusIdentityOf(snapshot) === session.statusIdentity &&
    snapshot.transport !== 'disconnected' &&
    session.cache.status === 'live'
    ? snapshot
    : null
}

export function statusIdentityOf(snapshot: RuntimeHostStatusSnapshot): string {
  return `${snapshot.pairingRevision}:${snapshot.status?.runtimeId ?? ''}`
}

/** Translate desktop-ID group-transfer commands issued by windowOwnership into paired-server IDs. */
export function translateOwnershipCommandForServer(
  cache: RemoteServerLayoutCache,
  command: GroupLayoutCommand
): LayoutCommand | null {
  const key = command.workspace
  if (command.type === 'openEditorTab') {
    const { file, view, fileId, expectedPreview } = command
    if (
      !fileId ||
      [file, view?.file].some(
        (entry) =>
          entry &&
          (entry.externalSshTargetId ||
            (entry.runtimeEnvironmentId && entry.runtimeEnvironmentId !== cache.environmentId))
      )
    ) {
      return null
    }
    const desktop = cache.desktopLayout(key)?.layout
    const raw = cache.get(key)
    const existing = desktop?.tabs.find(
      (entry) => entry.kind === command.contentType && entry.entityId === fileId
    )
    const native = (id: string) => {
      const tabId = cache.serverTabId(key, id)
      return tabId ? raw?.tabs.find((tab) => tab.id === tabId) : undefined
    }
    const nativeId = existing && native(existing.id)?.entityId
    const translated = serverEditorOpen(command, nativeId)
    if (expectedPreview) {
      const old = desktop?.tabs.find((tab) => tab.id === expectedPreview.tabId)
      const source = old && native(old.id)
      if (
        !source ||
        old?.entityId !== expectedPreview.entityId ||
        !desktop?.groups.some(
          (group) => group.id === expectedPreview.groupId && group.tabOrder.includes(old.id)
        )
      ) {
        return { ...translated, preview: undefined }
      }
      return {
        ...translated,
        expectedPreview: { ...expectedPreview, tabId: source.id, entityId: source.entityId }
      }
    }
    return expectedPreview === null ? { ...translated, expectedPreview: null } : translated
  }
  const mapTab = (desktopTabId: string): string =>
    cache.serverTabId(key, desktopTabId) ?? serverTabIdOf(desktopTabId)
  if (command.type === 'splitGroup' || command.type === 'promotePreviewTab') {
    return { ...command, tabId: mapTab(command.tabId) }
  }
  if (command.type === 'moveTab') {
    return {
      ...command,
      tabId: mapTab(command.tabId),
      ...(command.afterTabId ? { afterTabId: mapTab(command.afterTabId) } : {})
    }
  }
  if (command.type === 'moveTabs') {
    if (isMalformedMoveTabs(command)) {
      return null
    }
    const folds = command.editorFolds
    return {
      type: 'moveTabs',
      workspace: command.workspace,
      toGroupId: command.toGroupId,
      moves: command.moves.map((move) => ({
        ...move,
        tabId: mapTab(move.tabId),
        ...(move.afterTabId ? { afterTabId: mapTab(move.afterTabId) } : {})
      })),
      ...(folds?.length
        ? {
            editorFolds: folds.map((fold) => ({
              tabId: mapTab(fold.tabId),
              fromGroupId: fold.fromGroupId,
              survivorTabId: mapTab(fold.survivorTabId),
              survivorGroupId: fold.survivorGroupId
            }))
          }
        : {}),
      ...(command.split ? { split: { ...command.split } } : {})
    }
  }
  if (command.type === 'closeTabs') {
    return { ...command, tabIds: command.tabIds.map(mapTab) }
  }
  if (
    command.type === 'createEmptyGroup' ||
    command.type === 'closeEmptyGroup' ||
    command.type === 'setGroupRatios'
  ) {
    return command
  }
  return null
}

/** Capture pre-apply server->desktop tab IDs so closed/folded tabs still map back after cache eviction. */
export function captureServerToDesktopTabIds(
  cache: RemoteServerLayoutCache,
  workspaceKey: string,
  command?: GroupLayoutCommand,
  serverCommand?: LayoutCommand
): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  const record = (serverId: string | undefined, desktopId: string) => {
    if (serverId && serverId !== desktopId && !map.has(serverId)) {
      map.set(serverId, desktopId)
    }
  }
  for (const tab of cache.desktopLayout(workspaceKey)?.layout.tabs ?? []) {
    record(cache.serverTabId(workspaceKey, tab.id) ?? undefined, tab.id)
  }
  if (command?.type === 'moveTabs' && serverCommand?.type === 'moveTabs') {
    command.editorFolds?.forEach((fold, index) => {
      const serverFold = serverCommand.editorFolds?.[index]
      record(serverFold?.tabId, fold.tabId)
      record(serverFold?.survivorTabId, fold.survivorTabId)
    })
  } else if (command?.type === 'closeTabs' && serverCommand?.type === 'closeTabs') {
    command.tabIds.forEach((desktopId, index) => record(serverCommand.tabIds[index], desktopId))
  }
  return map
}

export function translateServerResultForDesktop(
  cache: RemoteServerLayoutCache,
  workspaceKey: string,
  result: LayoutCommandResult,
  preApplyServerToDesktop?: ReadonlyMap<string, string>
): LayoutCommandResult {
  if (result.tabId === undefined && !result.closed?.length && !result.refused?.length) {
    return result
  }
  const toDesktop = (serverId: string): string => {
    const mapped = cache.desktopTabId(workspaceKey, serverId)
    return mapped !== serverId ? mapped : (preApplyServerToDesktop?.get(serverId) ?? mapped)
  }
  return {
    ...result,
    ...(result.tabId !== undefined ? { tabId: toDesktop(result.tabId) } : {}),
    ...(result.closed?.length ? { closed: result.closed.map(toDesktop) } : {}),
    ...(result.refused?.length
      ? { refused: result.refused.map((entry) => ({ ...entry, tabId: toDesktop(entry.tabId) })) }
      : {})
  }
}

export type PreparedServerCommand =
  | { readonly ok: true; readonly command: LayoutCommand }
  | {
      readonly ok: false
      readonly code: 'workspace_not_found' | 'host_not_owned' | 'invalid_params'
    }

export function prepareServerCommandForApply(
  session: RemoteServerUpstreamSession,
  transport: RemoteServerLayoutTransport,
  command: GroupLayoutCommand
): PreparedServerCommand {
  if (command.type === 'moveTabs') {
    if (isMalformedMoveTabs(command)) {
      return { ok: false, code: 'invalid_params' }
    }
    if (command.editorFolds?.length || command.split || command.moves.length === 0) {
      const snapshot = trustedLiveSnapshot(session, transport)
      if (!snapshot || !hasAtomicMoveTabsCapability(snapshot)) {
        return { ok: false, code: 'host_not_owned' }
      }
    }
  }
  const translated = translateOwnershipCommandForServer(session.cache, command)
  if (!translated) {
    return { ok: false, code: 'workspace_not_found' }
  }
  if (translated.type !== 'openEditorTab') {
    return { ok: true, command: translated }
  }
  const snapshot = trustedLiveSnapshot(session, transport)
  if (!snapshot) {
    return { ok: false, code: 'workspace_not_found' }
  }
  return {
    ok: true,
    command: snapshot.status?.capabilities?.includes(LAYOUT_GUARDED_PREVIEW_CAPABILITY)
      ? translated
      : { ...translated, preview: undefined, expectedPreview: undefined }
  }
}

export function prepareServerCommand(
  session: RemoteServerUpstreamSession,
  transport: RemoteServerLayoutTransport,
  command: GroupLayoutCommand
): LayoutCommand | null {
  const prepared = prepareServerCommandForApply(session, transport, command)
  return prepared.ok ? prepared.command : null
}

export async function confirmEditorOpen(
  session: RemoteServerUpstreamSession,
  command: Extract<LayoutCommand, { type: 'openEditorTab' }>,
  reply: LayoutApplyReply | null,
  generation: number,
  epoch: string | undefined
): Promise<boolean> {
  if (reply && !reply.ok) {
    return true
  }
  const reached =
    reply?.frameSeq !== undefined &&
    (await session.waitForSeq(reply.frameSeq, APPLY_SEQ_WAIT_TIMEOUT_MS))
  const layout = session.cache.get(command.workspace)
  const tab = layout?.tabs.find((entry) => entry.id === reply?.result.tabId)
  if (
    reached &&
    generation === session.streamGeneration &&
    session.cache.epoch === epoch &&
    session.cache.status === 'live' &&
    tab &&
    tab.entityId === command.fileId &&
    tab.kind === command.contentType &&
    layout?.groups.some(
      (group) => (!command.groupId || group.id === command.groupId) && group.tabIds.includes(tab.id)
    )
  ) {
    return true
  }
  if (generation === session.streamGeneration && session.cache.status === 'live') {
    session.refreshUpstream('editor open needs reconciliation')
  }
  return false
}
