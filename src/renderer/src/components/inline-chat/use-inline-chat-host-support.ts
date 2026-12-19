import { useCallback, useEffect, useState } from 'react'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { InlineChatCapabilities } from '../../../../shared/inline-chat/inline-chat-types'
import { appStoreActions } from '@/store/actions'
import { useShallow } from '@/store/shallow'
import { useAppStoreEntry, useAppStoreFieldsWhen } from '@/store/use-app-store-keys'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import {
  isCurrentInlineChatSection,
  selectScopedEditorDraftsForOpenFile
} from '@/store/slices/inline-chat/draft-source'
import type { InlineChatFloatingWindowState } from '@/store/slices/inline-chat/store-types'
import { focusedInlineChatEditor, isInlineChatFrontOwner } from './drawer-floating-guard'
import { doesFloatingWindowMatchMonacoTarget } from './use-drawer-requests'
import type { ResolvedMonacoInlineChatTarget } from './drawer-rename-paths'

const EMPTY_DRAFTS: Record<string, string> = {}

export function useScopedEditorDraftsForFile(
  enabled: boolean,
  file: OpenFile | null
): Record<string, string> {
  return useAppStoreFieldsWhen(
    enabled && file !== null,
    ['editorDrafts', 'editorBufferIdOf', 'editorBufferViews', 'openFiles'],
    useShallow((s) => (file ? selectScopedEditorDraftsForOpenFile(s, file) : EMPTY_DRAFTS)),
    EMPTY_DRAFTS
  )
}

export function useCurrentInlineChatSection(win: InlineChatFloatingWindowState): boolean {
  return useAppStoreFieldsWhen(
    Boolean(win.section && win.viewTarget.kind !== 'commit'),
    [
      'openFiles',
      'repos',
      'worktreesByRepo',
      'detectedWorktreesByRepo',
      'folderWorkspaces',
      'projectGroups',
      'runtimeEnvironments',
      'runtimeEnvironmentCatalogHydrated',
      'removedRuntimeEnvironmentIds',
      'gitStatusByWorktree',
      'gitStatusHeadByWorktree',
      'gitBranchCompareSummaryByWorktree'
    ],
    (state) =>
      isCurrentInlineChatSection(
        { ...state, getKnownWorktreeById: appStoreActions.getKnownWorktreeById },
        win
      ),
    true
  )
}

export function useFocusedInlineChatActiveAnchorId(
  fileId: string | null | undefined,
  viewStateId: string | null | undefined,
  target: ResolvedMonacoInlineChatTarget | null
): string | null {
  return useAppStoreFieldsWhen(
    Boolean(fileId),
    [
      'inlineChatFloatingWindow',
      'activeWorkspaceKey',
      'activeWorktreeId',
      'activeView',
      'activePendingCreationId',
      'pendingWorktreeCreations',
      'activeTabType',
      'activeFileId',
      'activeGroupIdByWorktree',
      'groupsByWorktree',
      'unifiedTabsByWorktree',
      'activeWorkspaceExecutionHostId'
    ],
    (store) => {
      const win = store.inlineChatFloatingWindow
      if (!fileId || !doesFloatingWindowMatchMonacoTarget(win, target) || win.fileId !== fileId) {
        return null
      }
      const front = focusedInlineChatEditor(store)
      const owner = win.rememberedOwner?.editorTabId ?? front?.tabId ?? fileId
      const wrongPane = (viewStateId ?? fileId) !== owner
      if (wrongPane || (front && !isInlineChatFrontOwner(front, win, fileId))) {
        return null
      }
      return win.mode === 'thread' ? win.anchorId : win.existingAnchorId
    },
    null
  )
}

export function useInlineChatHostSupport(
  hostId: ExecutionHostId,
  enabled: boolean
): {
  readonly capabilities: InlineChatCapabilities | undefined
  readonly supported: boolean
  readonly canQueryHost: boolean
  readonly retryCapabilities: () => void
} {
  const [probedUnsupportedHostId, setProbedUnsupportedHostId] = useState<string | null>(null)
  const capabilities = useAppStoreEntry('inlineChatCapabilitiesByHost', hostId)
  const loadInlineChatCapabilities = appStoreActions.loadInlineChatCapabilities

  useEffect(() => {
    if (!enabled || capabilities !== undefined) {
      return undefined
    }
    let cancelled = false
    void loadInlineChatCapabilities(hostId)
      .then((result) => {
        if (!cancelled && !result.supported) {
          setProbedUnsupportedHostId(hostId)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProbedUnsupportedHostId(hostId)
        }
      })
    return () => {
      cancelled = true
    }
  }, [capabilities, enabled, hostId, loadInlineChatCapabilities])

  const retryCapabilities = useCallback(() => {
    if (capabilities === undefined) {
      setProbedUnsupportedHostId(null)
      void loadInlineChatCapabilities(hostId, { force: true })
    }
  }, [capabilities, hostId, loadInlineChatCapabilities])

  const supported =
    capabilities?.supported !== false &&
    !(capabilities === undefined && probedUnsupportedHostId === hostId)

  return {
    capabilities,
    supported,
    canQueryHost: enabled && capabilities?.supported === true,
    retryCapabilities
  }
}
