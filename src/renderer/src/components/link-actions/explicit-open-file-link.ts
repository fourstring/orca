import { toast } from 'sonner'
import { isPairedWebClientWindow } from '@/app-shell/chrome/desktop-window-chrome'
import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import { beginLinkOpenRequest } from '@/lib/links/link-open-request'
import { MAIN_WINDOW_KEY } from '../../../../shared/window-ownership/window-claims'
import type {
  ExplicitOpenFileListResult,
  ExplicitOpenFileResult,
  ExplicitOpenFileTarget,
  ExplicitOpenRefusalReason,
  ExplicitOpenWindowCandidate
} from '../../../../shared/window-ownership/window-open-file'
import { requestExplicitOpenFileConflictChoice } from './explicit-open-file-conflict-store'
import {
  isDirectExplicitOpenFileSource,
  resolveExplicitOpenFileDirect,
  type ExplicitOpenFileMenuTargets,
  type ExplicitOpenFileSource,
  type ResolvedExplicitOpenFile
} from './explicit-open-file-direct'
import { resolveExplicitOpenFileLink } from './explicit-open-file-resolve'

export {
  isDirectExplicitOpenFileSource,
  resolveExplicitOpenFileDirect,
  type ExplicitOpenFileDirectSource,
  type ExplicitOpenFileLinkSource,
  type ExplicitOpenFileMenuTargets,
  type ExplicitOpenFileSource,
  type ResolvedExplicitOpenFile
} from './explicit-open-file-direct'
export { resolveExplicitOpenFileLink } from './explicit-open-file-resolve'

export function isDesktopExplicitOpenAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    !isPairedWebClientWindow() &&
    typeof window.api?.ownership?.listExplicitOpenFileWindows === 'function' &&
    typeof window.api?.ownership?.openFileInWindow === 'function'
  )
}

export type ExplicitOpenFileMenuState =
  | { readonly kind: 'ready'; readonly targets: ExplicitOpenFileMenuTargets }
  | { readonly kind: 'refused'; readonly reason: string; readonly message: string }

export async function loadExplicitOpenFileWindowTargets(
  source: ExplicitOpenFileSource,
  signal: AbortSignal,
  t: Translate = translate
): Promise<ExplicitOpenFileMenuState | null> {
  const list = window.api?.ownership?.listExplicitOpenFileWindows
  if (!list || !isDesktopExplicitOpenAvailable()) {
    return null
  }
  const resolved = isDirectExplicitOpenFileSource(source)
    ? resolveExplicitOpenFileDirect(source, false, t)
    : await resolveExplicitOpenFileLink(source, () => !signal.aborted, false, t)
  if (signal.aborted) {
    return null
  }
  if (!resolved.ok) {
    if (!resolved.refusalCode || resolved.refusalCode === 'directory' || !resolved.message) {
      return null
    }
    return { kind: 'refused', reason: resolved.refusalCode, message: resolved.message }
  }
  let result: ExplicitOpenFileListResult
  try {
    result = await list({
      v: 1,
      origin: resolved.resolved.origin,
      display: resolved.resolved.display,
      file: resolved.resolved.file
    })
  } catch {
    return {
      kind: 'refused',
      reason: 'window_unavailable',
      message: refusalToastMessage('window_unavailable', t) ?? ''
    }
  }
  if (signal.aborted) {
    return null
  }
  if (!result.ok) {
    const message = refusalToastMessage(result.reason, t)
    return message ? { kind: 'refused', reason: result.reason, message } : null
  }
  return {
    kind: 'ready',
    targets: {
      resolved: resolved.resolved,
      windows: result.windows,
      hasMultipleLiveWindows: result.hasMultipleLiveWindows,
      canOpenNewWindow: result.canOpenNewWindow
    }
  }
}

export function formatExplicitWindowCandidateLabel(
  candidate: Pick<ExplicitOpenWindowCandidate, 'windowKey' | 'windowNumber' | 'title'>,
  t: Translate = translate
): string {
  if (candidate.windowKey === MAIN_WINDOW_KEY) {
    return t('sidebar.windowMenu.mainWindow', 'Main Window')
  }
  return t('linkActions.openInWindow.windowLabel', 'Window {{number}} \u00b7 {{title}}', {
    number: candidate.windowNumber,
    title: candidate.title
  })
}

const EXPLICIT_OPEN_BUDGET_MS = 15_000

function refusalToastMessage(reason: ExplicitOpenRefusalReason, t: Translate): string | null {
  switch (reason) {
    case 'cancelled':
      return null
    case 'unauthorized_resource':
    case 'forbidden':
      return t(
        'linkActions.openInWindow.unauthorized',
        'The selected window is not authorized to open this file.'
      )
    case 'window_unavailable':
    case 'no_share':
    case 'missing_group':
    case 'owner_empty':
      return t(
        'linkActions.openInWindow.windowUnavailable',
        'The selected window is no longer available for this workspace.'
      )
    case 'workspace_archived':
      return t('linkActions.openInWindow.archived', 'Archived workspaces cannot open new windows.')
    case 'host_outdated':
      return t(
        'tabWindow.hostOutdated',
        'Update Orca on this workspace’s server to move its tabs between windows.'
      )
    case 'stale_layout':
    case 'layout_unavailable':
    case 'display_mismatch':
      return t(
        'linkActions.openInWindow.layoutStale',
        'Workspace layout changed before opening. Please try again.'
      )
    case 'busy':
      return t('tabWindow.busy', 'This workspace is already moving between windows.')
    case 'conflict_changed':
      return t(
        'linkActions.openInWindow.conflictChanged',
        'Open tabs for this file changed. Please choose again.'
      )
    case 'ambiguous_group':
    case 'ambiguous_tab':
    case 'binding_changed':
    case 'commit_failed':
    case 'invalid_request':
    case 'missing_tab':
    case 'moved':
    case 'timeout':
    case 'unsupported':
      return t('linkActions.openInWindow.failed', 'Could not open file in the selected window.')
  }
}

export async function executeExplicitOpenFileLink(params: {
  readonly source: ExplicitOpenFileSource
  readonly target: ExplicitOpenFileTarget
  readonly targetLabel: string
  readonly preResolved?: ResolvedExplicitOpenFile
  readonly t?: Translate
}): Promise<void> {
  const t = params.t ?? translate
  const openInWindow = window.api?.ownership?.openFileInWindow
  if (!openInWindow) {
    toast.error(
      t(
        'linkActions.openInWindow.unsupported',
        'Opening in a specific window is not supported here.'
      )
    )
    return
  }
  const isCurrent = beginLinkOpenRequest()
  let resolvedOutcome = params.preResolved
    ? ({ ok: true, resolved: params.preResolved } as const)
    : isDirectExplicitOpenFileSource(params.source)
      ? resolveExplicitOpenFileDirect(params.source, true, t)
      : await resolveExplicitOpenFileLink(params.source, isCurrent, true, t)
  if (!isCurrent()) {
    return
  }
  if (
    resolvedOutcome.ok &&
    isDirectExplicitOpenFileSource(params.source) &&
    params.source.refineOnOpen
  ) {
    resolvedOutcome = await params.source.refineOnOpen(resolvedOutcome.resolved, isCurrent, t)
    if (!isCurrent()) {
      return
    }
  }
  if (!resolvedOutcome.ok) {
    if (resolvedOutcome.message) {
      toast.error(resolvedOutcome.message)
    }
    return
  }
  const { origin, display, file, position } = resolvedOutcome.resolved
  const call = (
    resolution?: Parameters<typeof openInWindow>[0]['resolution']
  ): Promise<ExplicitOpenFileResult> =>
    openInWindow({
      v: 1,
      budgetMs: EXPLICIT_OPEN_BUDGET_MS,
      origin,
      display,
      file,
      target: params.target,
      ...(position ? { position } : {}),
      ...(resolution ? { resolution } : {})
    })
  let result: ExplicitOpenFileResult
  try {
    result = await call()
  } catch {
    if (isCurrent()) {
      toast.error(
        t('linkActions.openInWindow.failed', 'Could not open file in the selected window.')
      )
    }
    return
  }
  if (result.status === 'conflict') {
    if (!isCurrent()) {
      return
    }
    const choice = await requestExplicitOpenFileConflictChoice({
      fileName: file.relativePath,
      holderWindowNumber: result.holderWindowNumber,
      holderTitle: result.holderTitle,
      targetLabel: params.targetLabel,
      relatedTabs: result.relatedTabs
    })
    if (choice === 'cancel' || !isCurrent()) {
      return
    }
    try {
      result = await call({
        kind: choice,
        conflictToken: result.conflictToken,
        holderWindowKey: result.holderWindowKey,
        holderDoc: result.holderDoc,
        primaryTab: {
          tabId: result.primaryTab.tabId,
          entityId: result.primaryTab.entityId,
          kind: result.primaryTab.kind
        }
      })
    } catch {
      if (isCurrent()) {
        toast.error(
          t('linkActions.openInWindow.failed', 'Could not open file in the selected window.')
        )
      }
      return
    }
  }
  if (!isCurrent() || result.status === 'completed') {
    return
  }
  if (result.status === 'unknown') {
    toast.warning(
      t(
        'linkActions.openInWindow.unconfirmed',
        'Could not confirm whether the file opened in that window. Check the target window before retrying.'
      )
    )
    return
  }
  if (result.status === 'notExecuted') {
    const message = refusalToastMessage(result.reason, t)
    if (message) {
      if (result.reason === 'conflict_changed') {
        toast.info(message)
      } else {
        toast.error(message)
      }
    }
  }
}
