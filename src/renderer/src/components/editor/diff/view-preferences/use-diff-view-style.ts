import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../../../../shared/window-ownership/window-claim-types'
import type { Tab } from '../../../../../../shared/workspace-layout/tab-groups/tab-types'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import { editorPlacementIndex } from '@/store/slices/editor/tabs/workspace-editor-files'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { useAppStoreEntry, useAppStoreKeyWhen } from '@/store/use-app-store-keys'
import {
  buildDiffViewStyleRefForFile,
  diffViewStyleStorageKey,
  readDiffViewStyle,
  resolveDiffViewStyle,
  setDiffViewStyle,
  subscribeDiffViewStyleKey,
  type DiffViewStyle,
  type DiffViewStyleContentFile,
  type DiffViewStyleKind
} from './diff-view-style'

const noopUnsubscribe = (): void => {}
const serverSnapshot = (): DiffViewStyle | undefined => undefined

function findDisplayInBucket(
  tabs: readonly Tab[] | undefined,
  worktreeId: string | null,
  tabId: string | null,
  fileId: string | null,
  expectedHost: ExecutionHostId | null
): WorkspaceIdentity | null {
  if (!tabs || !worktreeId || !tabId || !fileId || !expectedHost) {
    return null
  }
  const tab =
    tabs.find(
      (entry) =>
        entry.id === tabId &&
        entry.entityId === fileId &&
        (entry.executionHostId === undefined || entry.executionHostId === expectedHost)
    ) ?? tabs.find((entry) => entry.id === tabId && entry.entityId === fileId)
  return tab ? workspaceIdentityOf(tab.executionHostId ?? expectedHost, worktreeId) : null
}

/** Narrowly subscribes to this diff view's explicit style; pauses layout reads for non-diff surfaces. */
export function useFileDiffViewStylePreference(
  file: (Pick<OpenFile, 'id'> & DiffViewStyleContentFile) | null,
  viewStateScopeId: string | null | undefined,
  globalDefault: DiffViewStyle | undefined,
  kind: DiffViewStyleKind | null
): { readonly sideBySide: boolean; readonly toggleStyle: () => void } {
  const active = Boolean(file && kind)
  const fileId = active && file ? file.id : null
  const fileWorktreeId = active && file ? file.worktreeId : null
  const tabId = active ? (viewStateScopeId ?? fileId) : null
  const expectedHost = active && file ? getOpenFileExecutionHostId(file) : null
  // Most diff views sit in their own worktree bucket; subscribe only to that bucket when active.
  const ownBucketDisplay = useAppStoreEntry('unifiedTabsByWorktree', fileWorktreeId, (tabs) =>
    findDisplayInBucket(tabs, fileWorktreeId, tabId, fileId, expectedHost)
  )
  // Fall back across workspaces only when an active diff is hosted elsewhere (e.g. a parent Folder workspace).
  const crossWorkspaceDisplay = useAppStoreKeyWhen(
    active && ownBucketDisplay === null,
    'unifiedTabsByWorktree',
    (unifiedTabsByWorktree) => {
      if (!tabId || !fileId || !expectedHost) {
        return null
      }
      const tab = editorPlacementIndex(unifiedTabsByWorktree).tabById.get(tabId)
      if (!tab || tab.entityId !== fileId) {
        return null
      }
      return workspaceIdentityOf(tab.executionHostId ?? expectedHost, tab.worktreeId)
    },
    null
  )

  const ref = useMemo(() => {
    if (!file || !kind || !expectedHost) {
      return null
    }
    return buildDiffViewStyleRefForFile(file, viewStateScopeId, {
      display:
        ownBucketDisplay ??
        crossWorkspaceDisplay ??
        workspaceIdentityOf(expectedHost, file.worktreeId),
      kind
    })
  }, [crossWorkspaceDisplay, expectedHost, file, kind, ownBucketDisplay, viewStateScopeId])

  const key = ref ? diffViewStyleStorageKey(ref) : null
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      key === null ? noopUnsubscribe : subscribeDiffViewStyleKey(key, onStoreChange),
    [key]
  )
  const getSnapshot = useCallback(() => (ref ? readDiffViewStyle(ref) : undefined), [ref])
  const explicitStyle = useSyncExternalStore(subscribe, getSnapshot, serverSnapshot)
  const sideBySide = resolveDiffViewStyle(explicitStyle, globalDefault) === 'side-by-side'
  const toggleStyle = useCallback(() => {
    if (!ref) {
      return
    }
    const current = resolveDiffViewStyle(readDiffViewStyle(ref), globalDefault)
    setDiffViewStyle(ref, current === 'side-by-side' ? 'inline' : 'side-by-side')
  }, [globalDefault, ref])

  return { sideBySide, toggleStyle }
}
