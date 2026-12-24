// Store-free so store slices can send; `layout-owner-command` reads the store for other callers.
import {
  runtimeEnvironmentIdForWorkspaceOwner,
  runtimeEnvironmentIdUnlessTwin
} from '@/lib/workspace/ownership/resolve-owner'
import { callLayoutApply } from '@/runtime/workspace-layout/commands/layout-apply-call'
import {
  requestLayoutFrameResync,
  watchLayoutFrames
} from '@/runtime/workspace-layout/frames/layout-frame-position'
import {
  previewProtected,
  protectPreview,
  warnEditorIntentUnconfirmed
} from '@/store/slices/editor/tabs/editor-preview-protection'
import type { AppState } from '@/store/types'
import { holdTabPaneTree } from '@/runtime/workspace-layout/intents/layout-owner-pane-tree-holds'
import { holdDrawnTabs } from '@/runtime/workspace-layout/intents/layout-owner-drawn-tab-holds'
import {
  drawnTabHolds,
  holdsPaneTree,
  releaseLayoutApplyHolds
} from '@/runtime/workspace-layout/commands/layout-apply-hold-release'
import {
  handleServerLayoutReply,
  serverLayoutApplyFor
} from '@/runtime/workspace-layout/server/server-layout-apply'
import type { ServerMoveDrawnTabs } from '@/runtime/workspace-layout/server/server-layout-apply'
import {
  hasVerifiedLegacyLayout,
  LOCAL_LAYOUT_APPLY_ORIGIN,
  type LayoutApplyOrigin
} from '@/runtime/workspace-layout/server/server-layout-apply-routes'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type {
  LayoutApplyReply,
  LayoutCommandResult
} from '../../../../../shared/workspace-layout/workspace-layout-command-types'
import type { WindowLayoutCommand } from './window-layout-command'
export type { WindowLayoutCommand } from './window-layout-command'

/** `call_failed`: the call threw, and a thrown write is rolled back. */
export type WindowRefusalCode = Extract<LayoutApplyReply, { ok: false }>['code'] | 'call_failed'

export type LayoutApplyHandlers = {
  implicitEditorRoot?: true
  recoverEditor?: true
  apply: (result: LayoutCommandResult, origin: LayoutApplyOrigin) => void
  asToday: () => void
  refused?: (code: WindowRefusalCode) => void
  /** Main replied over RPC; its matching frame may still be awaited. */
  replied?: () => void
  /** The window already drew the change: frames keep its tabs as drawn until the answer is in. */
  drawn?: true
  /** The local call that applies it, when not `layout.apply` (a new tab main also starts). */
  call?: () => Promise<LayoutApplyReply>
  /** Main's frame shows the change: `act` runs then, releasing holds, instead of after main's disk write.
   *  Only for this window's own main; the reply still arrives after the write and must tolerate `act` having run. */
  framed?: { shows: () => boolean; act: () => void }
}

/** Main applies first; apply shows its result after the matching frame. Only possible paired-server ownership permits asToday (#18202); other refusals/thrown calls log and retain main’s drawing because window saves no longer persist changes. Frame-drawn paired workspaces route SERVER_ROUTED_LAYOUT_COMMANDS to their own main; other cases return false for existing caller behavior. */
export function sendLayoutApply(
  state: Parameters<typeof runtimeEnvironmentIdUnlessTwin>[0] &
    ServerMoveDrawnTabs &
    Partial<Pick<AppState, 'getTab'>>,
  worktreeId: string,
  command: WindowLayoutCommand,
  handlers: LayoutApplyHandlers
): boolean {
  // Use mirror ownership, never server focus: hostless rows are local. Twins retain local-main handling rather than choosing either host, matching terminal creation.
  const environmentId = runtimeEnvironmentIdUnlessTwin(state, worktreeId)
  // A paired server's workspace: its main takes the intent when its frames draw the workspace.
  const server = environmentId
    ? serverLayoutApplyFor(environmentId, worktreeId, command, state)
    : null
  const pin =
    (command.type === 'setTabProps' || command.type === 'moveTab') && command.isPinned
      ? state.getTab?.(command.tabId)
      : null
  if (
    server &&
    !server.route.editorServer &&
    (pin?.isPreview || command.type === 'promotePreviewTab')
  ) {
    handlers.refused?.('group_set_changed')
    warnEditorIntentUnconfirmed()
    return true
  }
  if (pin?.isPreview && pin.worktreeId === worktreeId && server && !server.route.guardedPreview) {
    if (previewProtected(pin)) {
      warnEditorIntentUnconfirmed()
      handlers.refused?.('group_set_changed')
      return true
    }
    const finish = protectPreview(pin)
    const refused = () => {
      finish(false)
      warnEditorIntentUnconfirmed()
      requestLayoutFrameResync(server.route.environmentId)
      handlers.refused?.('group_set_changed')
    }
    const sent = sendLayoutApply(
      state,
      worktreeId,
      { type: 'promotePreviewTab', tabId: pin.id },
      {
        apply: () => {
          const current = state.getTab?.(pin.id)
          if (
            !current ||
            current.isPreview ||
            current.entityId !== pin.entityId ||
            current.worktreeId !== worktreeId
          ) {
            refused()
            return
          }
          finish(true)
          if (!sendLayoutApply(state, worktreeId, command, handlers)) {
            refused()
          }
        },
        asToday: refused,
        refused
      }
    )
    if (!sent) {
      refused()
    }
    return true
  }
  if (environmentId && !server) {
    if (pin?.isPreview && !hasVerifiedLegacyLayout(environmentId)) {
      warnEditorIntentUnconfirmed()
      handlers.refused?.('group_set_changed')
      return true
    }
    return false
  }
  if (server?.viaDesktopMain && !server.route.editorServer) {
    if (command.type !== 'openEditorTab') {
      server.route.redraw()
    }
    handlers.refused?.('group_set_changed')
    return true
  }
  const pinFinish = pin?.isPreview && !previewProtected(pin) ? protectPreview(pin) : undefined
  const hold =
    holdsPaneTree(command.type) && 'tabId' in command ? holdTabPaneTree(command.tabId) : null
  const tabHolds = handlers.drawn ? drawnTabHolds(worktreeId, command) : []
  const tabHold = tabHolds.length > 0 ? holdDrawnTabs(tabHolds) : null
  const { replied, release } = releaseLayoutApplyHolds(command.type, [hold, tabHold])
  const target: RuntimeClientTarget = server
    ? server.viaDesktopMain
      ? { kind: 'local' }
      : { kind: 'environment', environmentId: server.route.environmentId }
    : { kind: 'local' }
  const { framed } = handlers
  const stopWatching =
    framed && !server
      ? watchLayoutFrames(() => {
          if (!framed.shows()) {
            return false
          }
          release()
          framed.act()
          return true
        })
      : null
  const answer = (reply: LayoutApplyReply | null): void => {
    stopWatching?.()
    try {
      if (server) {
        handleServerLayoutReply(server, command.type, reply, handlers)
      } else if (reply) {
        handleReply(state, worktreeId, command, reply, handlers)
      } else {
        handlers.refused?.('call_failed')
      }
    } finally {
      if (pin && pinFinish) {
        const actual = state.getTab?.(pin.id)
        const confirmed =
          !!actual &&
          actual.entityId === pin.entityId &&
          !actual.isPreview &&
          actual.isPinned === true
        pinFinish(confirmed)
        if (!confirmed) {
          warnEditorIntentUnconfirmed()
          requestLayoutFrameResync(server?.route.environmentId)
        }
      }
      release()
    }
  }
  const onReplied = handlers.replied
    ? () => {
        replied()
        handlers.replied?.()
      }
    : replied
  callLayoutApply(
    target,
    worktreeId,
    server?.command ?? command,
    answer,
    onReplied,
    server ? undefined : handlers.call,
    server?.route.environmentId,
    command.type === 'openEditorTab' && (server || handlers.recoverEditor)
      ? {
          server: server?.route.editorServer,
          recover: handlers.recoverEditor,
          implicitRoot: handlers.implicitEditorRoot
        }
      : undefined,
    server?.viaDesktopMain && command.type !== 'openEditorTab'
      ? server.route.editorServer
      : undefined
  )
  return true
}

/**
 * Sends one intent to a paired server's main, never this window's: a workspace's editor tabs
 * handed over before that server's frames draw it (H5d).
 */
export function sendToServerMain(
  environmentId: string,
  worktreeId: string,
  command: WindowLayoutCommand,
  answer: (reply: LayoutApplyReply | null) => void
): void {
  callLayoutApply({ kind: 'environment', environmentId }, worktreeId, command, answer)
}

function handleReply(
  state: Parameters<typeof runtimeEnvironmentIdUnlessTwin>[0],
  worktreeId: string,
  command: WindowLayoutCommand,
  reply: LayoutApplyReply,
  handlers: LayoutApplyHandlers
): void {
  if (reply.ok) {
    handlers.apply(reply.result, LOCAL_LAYOUT_APPLY_ORIGIN)
  } else if (refusalActsAsToday(state, worktreeId, reply.code)) {
    handlers.asToday()
  } else {
    console.warn(`[layout-owner] ${command.type} refused:`, reply.code)
    handlers.refused?.(reply.code)
  }
}

/** A refusal the window answers as today: a twin's, which main may route to a paired server, whose
 *  layout the window still mirrors. */
export function refusalActsAsToday(
  state: Parameters<typeof runtimeEnvironmentIdUnlessTwin>[0],
  worktreeId: string,
  code: WindowRefusalCode
): boolean {
  return (
    code === 'host_not_owned' &&
    runtimeEnvironmentIdForWorkspaceOwner(state, { workspaceId: worktreeId }).kind !== 'resolved'
  )
}

const keepWindowCopy = (): void => {}

/** Records a change the window already made: drawn as the window made it until main answers. */
export function recordLayoutApply(
  state: Parameters<typeof sendLayoutApply>[0],
  worktreeId: string,
  command: WindowLayoutCommand
): void {
  sendLayoutApply(state, worktreeId, command, {
    apply: keepWindowCopy,
    asToday: keepWindowCopy,
    drawn: true
  })
}
