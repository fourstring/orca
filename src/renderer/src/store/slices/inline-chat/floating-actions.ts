import type { StateCreator } from 'zustand'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import { normalizeInlineChatWorktreeSelector } from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { AppState } from '../../types'
import { rememberInlineChatWindow, resolveInlineChatStoreHostId } from './slice-commit'
import { resolveInlineChatTabWorkspaceId } from '@/components/inline-chat/drawer-floating-guard'
import { moveInlineChatComposer } from './composer-lifetime'
import {
  findAnchorSnapshot,
  openWindowClearingHidden,
  setBoundedHiddenEntry
} from './floating-window-transitions'
import { verifiedInlineChatSnapshot } from './thread-owner'
import { areFloatingWindowsEqual, areInlineChatAnchorRectsEqual } from './state-equality'
import {
  buildInlineChatFileResolutionKey,
  clampInlineChatFloatingGeometry,
  normalizeInlineChatFileKeyPath,
  persistInlineChatFloatingSize
} from './store-keys'
import type { InlineChatSlice } from './store-types'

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

export function createInlineChatFloatingActions(set: InlineChatSet): FloatingWindowActions {
  return {
    openInlineChatFloatingWindow: (input) => {
      const hostId = resolveInlineChatStoreHostId(input.hostId)
      if (!hostId) {
        return
      }
      set((state) => {
        const resolutionKey = input.resolutionKey ?? buildInlineChatFileResolutionKey(input)
        const anchorSnapshot =
          input.anchorSnapshot !== undefined
            ? input.anchorSnapshot
            : findAnchorSnapshot(state, resolutionKey, input.anchorId)
        const tabWorkspaceId =
          input.tabWorkspaceId ??
          resolveInlineChatTabWorkspaceId(state, input.fileId, hostId, input.worktreeId)
        return openWindowClearingHidden(state, {
          mode: 'thread',
          section: input.section,
          historyOnly: input.historyOnly,
          hostId,
          worktree: normalizeInlineChatWorktreeSelector(input.worktree),
          worktreeId: input.worktreeId,
          ...(tabWorkspaceId ? { tabWorkspaceId } : {}),
          fileId: input.fileId,
          filePath: normalizeInlineChatFileKeyPath(input.filePath),
          viewTarget: input.viewTarget,
          resolutionKey,
          surfaceKind: input.surfaceKind,
          anchorId: input.anchorId,
          threadId: input.threadId,
          sessionId: input.sessionId,
          anchorSnapshot,
          anchorRect: input.anchorRect ?? null
        })
      })
    },

    openInlineChatDraft: (input, viewStateId) => {
      const hostId = resolveInlineChatStoreHostId(input.hostId)
      if (!hostId) {
        return
      }
      set((state) => {
        const tabWorkspaceId =
          input.tabWorkspaceId ??
          resolveInlineChatTabWorkspaceId(
            state,
            input.fileId,
            hostId,
            input.worktreeId,
            viewStateId
          )
        const draftBody = {
          mode: 'draft' as const,
          proof: input.proof,
          section: input.section,
          hostId,
          worktree: normalizeInlineChatWorktreeSelector(input.worktree),
          worktreeId: input.worktreeId,
          ...(tabWorkspaceId ? { tabWorkspaceId } : {}),
          fileId: input.fileId,
          filePath: normalizeInlineChatFileKeyPath(input.filePath),
          viewTarget: input.viewTarget,
          resolutionKey: input.resolutionKey ?? buildInlineChatFileResolutionKey(input),
          surfaceKind: input.surfaceKind,
          composer: input.composer,
          existingAnchorId: input.existingAnchorId ?? null,
          reanchor: input.reanchor,
          range: input.range,
          selectedRawText: input.selectedRawText,
          selectedVisibleText: input.selectedVisibleText ?? null,
          visibleTextOccurrence: input.visibleTextOccurrence ?? null,
          mdBlockStartLine: input.mdBlockStartLine ?? null,
          mdBlockEndLine: input.mdBlockEndLine ?? null,
          languageId: input.languageId ?? null,
          isDiffOriginalSide: input.isDiffOriginalSide ?? false,
          ...(input.dirtyBuffer ? { dirtyBuffer: input.dirtyBuffer } : {}),
          anchorRect: input.anchorRect ?? null
        }
        const current = state.inlineChatFloatingWindow
        const reuseCurrentDraftId =
          input.draftId === undefined &&
          current?.mode === 'draft' &&
          areFloatingWindowsEqual(current, { ...draftBody, draftId: current.draftId })
        const draftId =
          input.draftId ?? (reuseCurrentDraftId ? current.draftId : createNonSecureContextUuid())
        return openWindowClearingHidden(state, { ...draftBody, draftId }, viewStateId)
      })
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

    hideInlineChatFloatingWindowForFile: (fileId, owner) => {
      set((state) => {
        const current = state.inlineChatFloatingWindow
        if (!current || current.fileId !== fileId) {
          return state
        }
        return {
          inlineChatFloatingWindow: null,
          inlineChatHiddenByFileId: setBoundedHiddenEntry(
            state.inlineChatHiddenByFileId,
            fileId,
            rememberInlineChatWindow(owner ? { ...current, rememberedOwner: owner } : current)
          )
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
        const restored = { ...remembered, fileId }
        if (restored.mode === 'thread') {
          const cached = findAnchorSnapshot(state, restored.resolutionKey, restored.anchorId)
          restored.anchorSnapshot =
            verifiedInlineChatSnapshot(restored, cached) ?? restored.anchorSnapshot
        }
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
          current.anchorSnapshot === nextSnapshot
        ) {
          return state
        }
        return {
          inlineChatFloatingWindow: moveInlineChatComposer(current, {
            ...current,
            anchorId: nextAnchorId,
            threadId: input.threadId,
            sessionId: input.sessionId,
            anchorSnapshot: nextSnapshot
          })
        }
      })
    },

    setInlineChatFloatingGeometry: (geometry, viewport, options) => {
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
        const shouldPersist = options?.persist !== false
        const unchanged =
          merged.width === current.width &&
          merged.height === current.height &&
          merged.x === current.x &&
          merged.y === current.y
        if (unchanged) {
          if (shouldPersist && (geometry.width !== undefined || geometry.height !== undefined)) {
            persistInlineChatFloatingSize(merged.width, merged.height)
          }
          return state
        }
        if (shouldPersist && (merged.width !== current.width || merged.height !== current.height)) {
          persistInlineChatFloatingSize(merged.width, merged.height)
        }
        return { inlineChatFloatingGeometry: merged }
      })
    },

    setInlineChatFloatingAnchorRect: (anchorRect) => {
      set((state) => {
        const current = state.inlineChatFloatingWindow
        if (!current || areInlineChatAnchorRectsEqual(current.anchorRect, anchorRect)) {
          return state
        }
        return { inlineChatFloatingWindow: { ...current, anchorRect } }
      })
    }
  }
}
