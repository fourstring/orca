import type { StateCreator } from 'zustand'
import { normalizeInlineChatWorktreeSelector } from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { AppState } from '../../types'
import {
  clampInlineChatFloatingGeometry,
  persistInlineChatFloatingSize
} from './inline-chat-floating-geometry'
import {
  normalizeInlineChatFileKeyPath,
  normalizeInlineChatStoreHostId
} from './inline-chat-store-keys'
import type {
  InlineChatFloatingWindowState,
  InlineChatRememberedFileWindow,
  InlineChatSlice
} from './inline-chat-store-types'

type InlineChatSet = Parameters<StateCreator<AppState, [], [], InlineChatSlice>>[0]

type FloatingWindowActions = Pick<
  InlineChatSlice,
  | 'openInlineChatFloatingWindow'
  | 'openInlineChatDraft'
  | 'closeInlineChatFloatingWindow'
  | 'hideInlineChatFloatingWindowForFile'
  | 'restoreInlineChatFloatingWindowForFile'
  | 'clearInlineChatFileMemory'
  | 'selectInlineChatThread'
  | 'setInlineChatFloatingGeometry'
  | 'setInlineChatFloatingAnchorRect'
>

function toRememberedWindow(win: InlineChatFloatingWindowState): InlineChatRememberedFileWindow {
  const { fileId: _fileId, hidden: _hidden, ...remembered } = win
  return remembered
}

function findAnchorSnapshot(state: AppState, resolutionKey: string | null, anchorId: string) {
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

function openWindowClearingHidden(
  state: AppState,
  fileId: string | null,
  nextWindow: InlineChatFloatingWindowState
): Partial<AppState> {
  if (fileId && Object.hasOwn(state.inlineChatHiddenByFileId, fileId)) {
    const nextHidden = { ...state.inlineChatHiddenByFileId }
    delete nextHidden[fileId]
    return { inlineChatFloatingWindow: nextWindow, inlineChatHiddenByFileId: nextHidden }
  }
  return { inlineChatFloatingWindow: nextWindow }
}

export function createInlineChatFloatingActions(set: InlineChatSet): FloatingWindowActions {
  return {
    openInlineChatFloatingWindow: (input) => {
      set((state) => {
        const resolutionKey = input.resolutionKey ?? null
        const anchorSnapshot =
          input.anchorSnapshot !== undefined
            ? input.anchorSnapshot
            : findAnchorSnapshot(state, resolutionKey, input.anchorId)
        return openWindowClearingHidden(state, input.fileId, {
          mode: 'thread',
          hostId: normalizeInlineChatStoreHostId(input.hostId),
          worktree: normalizeInlineChatWorktreeSelector(input.worktree),
          worktreeId: input.worktreeId,
          fileId: input.fileId,
          filePath: normalizeInlineChatFileKeyPath(input.filePath),
          viewTarget: input.viewTarget,
          resolutionKey,
          surfaceKind: input.surfaceKind,
          anchorId: input.anchorId,
          threadId: input.threadId,
          sessionId: input.sessionId,
          anchorSnapshot,
          anchorRect: input.anchorRect ?? null,
          hidden: false
        })
      })
    },

    openInlineChatDraft: (input) => {
      set((state) =>
        openWindowClearingHidden(state, input.fileId, {
          mode: 'draft',
          hostId: normalizeInlineChatStoreHostId(input.hostId),
          worktree: normalizeInlineChatWorktreeSelector(input.worktree),
          worktreeId: input.worktreeId,
          fileId: input.fileId,
          filePath: normalizeInlineChatFileKeyPath(input.filePath),
          viewTarget: input.viewTarget,
          resolutionKey: input.resolutionKey ?? null,
          surfaceKind: input.surfaceKind,
          existingAnchorId: input.existingAnchorId ?? null,
          range: input.range,
          selectedRawText: input.selectedRawText,
          selectedVisibleText: input.selectedVisibleText ?? null,
          visibleTextOccurrence: input.visibleTextOccurrence ?? null,
          mdBlockStartLine: input.mdBlockStartLine ?? null,
          mdBlockEndLine: input.mdBlockEndLine ?? null,
          languageId: input.languageId ?? null,
          isDiffOriginalSide: input.isDiffOriginalSide ?? false,
          ...(input.dirtyBuffer ? { dirtyBuffer: input.dirtyBuffer } : {}),
          anchorRect: input.anchorRect ?? null,
          hidden: false
        })
      )
    },

    closeInlineChatFloatingWindow: () => {
      set((state) => {
        const current = state.inlineChatFloatingWindow
        if (!current) {
          return state
        }
        if (current.fileId && Object.hasOwn(state.inlineChatHiddenByFileId, current.fileId)) {
          const nextHidden = { ...state.inlineChatHiddenByFileId }
          delete nextHidden[current.fileId]
          return { inlineChatFloatingWindow: null, inlineChatHiddenByFileId: nextHidden }
        }
        return { inlineChatFloatingWindow: null }
      })
    },

    hideInlineChatFloatingWindowForFile: (fileId) => {
      set((state) => {
        const current = state.inlineChatFloatingWindow
        if (!current || current.fileId !== fileId) {
          return state
        }
        return {
          inlineChatFloatingWindow: null,
          inlineChatHiddenByFileId: {
            ...state.inlineChatHiddenByFileId,
            [fileId]: toRememberedWindow(current)
          }
        }
      })
    },

    restoreInlineChatFloatingWindowForFile: (fileId) => {
      set((state) => {
        const remembered = state.inlineChatHiddenByFileId[fileId]
        if (!remembered) {
          return state
        }
        const nextHidden = { ...state.inlineChatHiddenByFileId }
        delete nextHidden[fileId]
        const restored: InlineChatFloatingWindowState =
          remembered.mode === 'thread'
            ? {
                ...remembered,
                fileId,
                anchorSnapshot:
                  findAnchorSnapshot(state, remembered.resolutionKey, remembered.anchorId) ??
                  remembered.anchorSnapshot,
                hidden: false
              }
            : { ...remembered, fileId, hidden: false }
        return { inlineChatFloatingWindow: restored, inlineChatHiddenByFileId: nextHidden }
      })
    },

    clearInlineChatFileMemory: (fileId) => {
      set((state) => {
        const closeActive = state.inlineChatFloatingWindow?.fileId === fileId
        const hasHidden = Object.hasOwn(state.inlineChatHiddenByFileId, fileId)
        if (!closeActive && !hasHidden) {
          return state
        }
        const nextHidden = hasHidden ? { ...state.inlineChatHiddenByFileId } : undefined
        if (nextHidden) {
          delete nextHidden[fileId]
        }
        return {
          ...(closeActive ? { inlineChatFloatingWindow: null } : {}),
          ...(nextHidden ? { inlineChatHiddenByFileId: nextHidden } : {})
        }
      })
    },

    selectInlineChatThread: (input) => {
      set((state) => {
        const current = state.inlineChatFloatingWindow
        if (!current || current.mode !== 'thread') {
          return state
        }
        const nextAnchorId = input.anchorId ?? current.anchorId
        const nextSnapshot =
          input.anchorSnapshot !== undefined
            ? input.anchorSnapshot
            : nextAnchorId !== current.anchorId
              ? findAnchorSnapshot(state, current.resolutionKey, nextAnchorId)
              : current.anchorSnapshot
        if (
          current.anchorId === nextAnchorId &&
          current.threadId === input.threadId &&
          current.sessionId === input.sessionId &&
          current.anchorSnapshot === nextSnapshot &&
          !current.hidden
        ) {
          return state
        }
        return {
          inlineChatFloatingWindow: {
            ...current,
            anchorId: nextAnchorId,
            threadId: input.threadId,
            sessionId: input.sessionId,
            anchorSnapshot: nextSnapshot,
            hidden: false
          }
        }
      })
    },

    setInlineChatFloatingGeometry: (geometry, viewport) => {
      set((state) => {
        const current = state.inlineChatFloatingGeometry
        const merged = clampInlineChatFloatingGeometry(
          {
            width: geometry.width ?? current.width,
            height: geometry.height ?? current.height,
            x: geometry.x !== undefined ? geometry.x : current.x,
            y: geometry.y !== undefined ? geometry.y : current.y
          },
          viewport
        )
        if (
          merged.width === current.width &&
          merged.height === current.height &&
          merged.x === current.x &&
          merged.y === current.y
        ) {
          return state
        }
        if (merged.width !== current.width || merged.height !== current.height) {
          persistInlineChatFloatingSize(merged.width, merged.height)
        }
        return { inlineChatFloatingGeometry: merged }
      })
    },

    setInlineChatFloatingAnchorRect: (anchorRect) => {
      set((state) => {
        const current = state.inlineChatFloatingWindow
        if (!current) {
          return state
        }
        const prev = current.anchorRect
        if (
          prev === anchorRect ||
          (prev &&
            anchorRect &&
            prev.top === anchorRect.top &&
            prev.left === anchorRect.left &&
            prev.width === anchorRect.width &&
            prev.height === anchorRect.height)
        ) {
          return state
        }
        return { inlineChatFloatingWindow: { ...current, anchorRect } }
      })
    }
  }
}
