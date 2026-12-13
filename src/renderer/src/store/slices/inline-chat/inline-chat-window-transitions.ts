import type { AppState } from '../../types'
import { commitInlineChatSlicePatch } from './inline-chat-slice-commit'
import type {
  InlineChatFloatingWindowState,
  InlineChatRememberedFileWindow
} from './inline-chat-store-types'
import { pruneHiddenByFile } from './inline-chat-window-sync'

export function rememberInlineChatWindow(
  win: InlineChatFloatingWindowState
): InlineChatRememberedFileWindow {
  const { fileId: _fileId, ...remembered } = win
  return remembered
}

type WindowTransition = (
  win: InlineChatFloatingWindowState,
  visible: boolean
) => InlineChatFloatingWindowState | null

export function transitionRememberedWindows(
  hidden: AppState['inlineChatHiddenByFileId'],
  transition: WindowTransition
) {
  return pruneHiddenByFile(hidden, (entry, fileId) => {
    const current = { ...entry, fileId }
    const next = transition(current, false)
    return current === next ? entry : next && rememberInlineChatWindow(next)
  })
}

export function transitionInlineChatWindows(
  state: AppState,
  resolutions: AppState['inlineChatFileResolutions'],
  transition: WindowTransition
): AppState | Partial<AppState> {
  const active = state.inlineChatFloatingWindow
  const hidden = transitionRememberedWindows(state.inlineChatHiddenByFileId, transition)
  return commitInlineChatSlicePatch(state, resolutions, active && transition(active, true), hidden)
}
