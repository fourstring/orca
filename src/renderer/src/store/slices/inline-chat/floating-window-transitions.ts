import type { AppState } from '../../types'
import { moveInlineChatComposer } from './composer-lifetime'
import { admitInlineChatWindow } from './draft-source'
import { areFloatingWindowsEqual } from './state-equality'
import type { InlineChatFloatingWindowState, InlineChatRememberedFileWindow } from './store-types'

const MAX_INLINE_CHAT_HIDDEN_FILES = 32

export function findAnchorSnapshot(
  state: AppState,
  resolutionKey: string | null,
  anchorId: string
) {
  const result = resolutionKey ? state.inlineChatFileResolutions[resolutionKey]?.result : null
  if (!result) {
    return null
  }
  return (
    result.anchored.find((anchor) => anchor.anchorId === anchorId) ??
    result.unanchored.find((anchor) => anchor.anchorId === anchorId) ??
    null
  )
}

export function openWindowClearingHidden(
  state: AppState,
  nextWindow: InlineChatFloatingWindowState,
  viewStateId?: string | null
): AppState | Partial<AppState> {
  const { fileId } = nextWindow
  const hidden = fileId && state.inlineChatHiddenByFileId[fileId]
  const owner = hidden ? { ...hidden, fileId } : state.inlineChatFloatingWindow
  const admitted = admitInlineChatWindow(state, owner, nextWindow, viewStateId)
  const sameWindow = areFloatingWindowsEqual(state.inlineChatFloatingWindow, admitted)
  if (!admitted || (sameWindow && !hidden)) {
    return state
  }
  const opened = moveInlineChatComposer(owner, admitted)
  if (hidden && fileId !== null) {
    const nextHidden = { ...state.inlineChatHiddenByFileId }
    delete nextHidden[fileId]
    return {
      ...(sameWindow ? {} : { inlineChatFloatingWindow: opened }),
      inlineChatHiddenByFileId: nextHidden
    }
  }
  return { inlineChatFloatingWindow: opened }
}

export function setBoundedHiddenEntry(
  current: Record<string, InlineChatRememberedFileWindow>,
  fileId: string,
  entry: InlineChatRememberedFileWindow
): Record<string, InlineChatRememberedFileWindow> {
  const next: Record<string, InlineChatRememberedFileWindow> = {}
  const keys = Object.keys(current).filter((key) => key !== fileId)
  const start = Math.max(0, keys.length - (MAX_INLINE_CHAT_HIDDEN_FILES - 1))
  for (let index = start; index < keys.length; index += 1) {
    const key = keys[index]
    next[key] = current[key]
  }
  next[fileId] = entry
  return next
}
