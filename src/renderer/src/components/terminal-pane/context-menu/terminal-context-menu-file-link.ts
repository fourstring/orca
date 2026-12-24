import type { ManagedPane } from '@/lib/pane-manager/pane-manager-types'
import { showFileLinkOpenFailureToast } from '@/lib/files/open/file-link-open-failure-toast'
import { getConnectionId } from '@/lib/workspace/ownership/connection-context'
import { useAppStore } from '@/store/index'
import { getTerminalFileContext } from '../host-files/terminal-file-path-mapping'
import { resolvePaneWslDistro } from '../host-state/terminal-pane-wsl-distro'
import { getTerminalBufferPositionForMouseEvent } from '../input/pointer/terminal-mouse-buffer-position'
import type { PaneCwdMap } from '../layout/split/resolve-split-cwd'
import {
  buildFileLinkActions,
  type FileLinkActions
} from '../links/files/terminal-file-link-actions'
import {
  collectTerminalFileLinkCandidates,
  pickVerifiedTerminalFileLink,
  probeTerminalFileLinkCandidates,
  terminalFileHostFingerprint,
  type ClickedFileLink
} from '../links/files/terminal-file-link-hit-testing'
import type { TerminalPathExistsCache } from '../links/files/terminal-path-exists-cache'
import {
  resolveTerminalHttpLinkSourceOwner,
  resolveTerminalLinkRuntimeEnvironmentId,
  resolveTerminalRuntimeHandle
} from '../links/http/terminal-http-link-source-owner'
import { resolvePaneLinkCwd } from '../links/pane-link-cwd'
import { resolveTerminalHomePathFromEnv } from '../mounting/terminal-home-path'
import type { PtyTransport } from '../pty-transport/pty-transport-types'

export type TerminalContextMenuFileLinkDeps = {
  readonly tabId: string
  readonly worktreeId: string
  readonly fallbackCwd: string
  readonly paneCwd: PaneCwdMap
  readonly paneTransports: Map<number, PtyTransport>
  readonly pathExistsCache?: TerminalPathExistsCache
  readonly startupEnv?: Record<string, string>
}

export type TerminalContextMenuFileLinkDetection = {
  readonly initial: FileLinkActions | null
  readonly resolveConfirmed?: () => Promise<FileLinkActions | null>
}

/** Lazily detect a file link under a terminal right-click point; never runs on render or hover. */
export function detectTerminalContextMenuFileLink(
  pane: ManagedPane | null,
  event: MouseEvent,
  deps: TerminalContextMenuFileLinkDeps
): TerminalContextMenuFileLinkDetection {
  if (!pane) {
    return { initial: null }
  }
  const position = getTerminalBufferPositionForMouseEvent(pane.terminal, event)
  if (!position) {
    return { initial: null }
  }
  const state = useAppStore.getState()
  const worktreePath = state.getKnownWorktreeById(deps.worktreeId)?.path ?? deps.fallbackCwd
  const cwd = resolvePaneLinkCwd(deps.paneCwd, pane.id, deps.fallbackCwd)
  const buffer = pane.terminal.buffer.active
  const transport = deps.paneTransports.get(pane.id)
  const runtimeEnvironmentId = resolveTerminalLinkRuntimeEnvironmentId(
    transport,
    state,
    deps.worktreeId
  )
  const wslDistro = getConnectionId(deps.worktreeId)
    ? null
    : resolvePaneWslDistro(state, deps.worktreeId, worktreePath)
  const host = {
    cwd,
    homePath: resolveTerminalHomePathFromEnv(deps.startupEnv),
    homeOnHost: true,
    worktreeId: deps.worktreeId,
    worktreePath,
    runtimeEnvironmentId,
    wslDistro
  }
  const selection = collectTerminalFileLinkCandidates(
    buffer,
    position,
    pane.terminal.cols,
    host,
    deps.pathExistsCache,
    { allowUnconfirmedGuesses: true }
  )
  if (!selection) {
    return { initial: null }
  }
  const terminalHandle = resolveTerminalRuntimeHandle(transport)
  const sourceOwner = resolveTerminalHttpLinkSourceOwner(transport)
  const toActions = (link: ClickedFileLink): FileLinkActions =>
    buildFileLinkActions(
      link.absolutePath,
      link.line,
      link.column,
      {
        worktreeId: deps.worktreeId,
        worktreePath,
        runtimeEnvironmentId,
        wslDistro,
        terminalHandle,
        relativeLinkPath: link.pathText,
        relativeLinkCwd: cwd,
        sourceTabId: deps.tabId,
        onOpenFailure: (failure) => showFileLinkOpenFailureToast(link.absolutePath, failure)
      },
      sourceOwner
    )
  const { best, toProbe, visible, immediate } = selection
  if (toProbe.length === 0 || (!best && toProbe.length === 1 && !toProbe[0].guess)) {
    const chosen = best ?? toProbe[0] ?? visible
    return { initial: chosen ? toActions(chosen) : null }
  }
  const clickedHost = terminalFileHostFingerprint(toProbe[0].fileContext)
  const initialActions = immediate ? toActions(immediate) : null
  return {
    initial: initialActions,
    resolveConfirmed: async () => {
      const existing = await probeTerminalFileLinkCandidates(
        toProbe,
        deps.pathExistsCache,
        terminalHandle
      )
      const currentHost = terminalFileHostFingerprint(
        getTerminalFileContext(deps.worktreeId, worktreePath, runtimeEnvironmentId)
      )
      if (currentHost !== clickedHost) {
        return null
      }
      const chosen = pickVerifiedTerminalFileLink(existing, selection)
      if (!chosen) {
        return null
      }
      if (
        immediate &&
        chosen.absolutePath === immediate.absolutePath &&
        chosen.line === immediate.line &&
        chosen.column === immediate.column
      ) {
        return initialActions
      }
      return toActions(chosen)
    }
  }
}
