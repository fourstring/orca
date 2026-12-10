import { shortcutPlatform } from '@/app-shell/chrome/app-window-chrome'
import { getRuntimeTargetForFileOwner } from '@/lib/files/access/file-owner-runtime-target'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import { buildComparableEditorFileKey } from '../../../shared/multi-window/comparable-editor-file-key'
import { ORCA_MULTI_WINDOW_ENABLED } from '../../../shared/multi-window/multi-window-switch'
import { emitWindowEvent } from './window-bus-client'

/** Publishes this workbench window's unsaved editor buffer leases to main's DirtyBufferLeaseRegistry. */
export function startWorkbenchDirtyBufferLeasePublisher(): () => void {
  const windowsApi = typeof window !== 'undefined' ? window.api?.windows : undefined
  // Auxiliary windows report canDetachWindows=false (only primary detaches) yet still own dirty buffers.
  const canPublishLeases =
    windowsApi?.canDetachWindows === true ||
    (ORCA_MULTI_WINDOW_ENABLED && windowsApi?.bootstrap?.role === 'auxiliary-workbench')
  if (!canPublishLeases) {
    return () => {}
  }
  let held = new Map<string, string>()
  const release = (comparableKey: string): void =>
    emitWindowEvent({ kind: 'main' }, 'dirtyBufferLease.release', { comparableKey })

  const syncLeases = (state: AppState): void => {
    const next = new Map<string, string>()
    for (const file of state.openFiles) {
      if ((!file.isDirty && state.editorDrafts[file.id] === undefined) || !file.worktreeId) {
        continue
      }
      const target = getRuntimeTargetForFileOwner(state, file.worktreeId, file.runtimeEnvironmentId)
      const scope = {
        environmentId: target?.kind === 'environment' ? target.environmentId : null,
        hostId: getOpenFileExecutionHostId(file),
        filePath: file.filePath,
        platform: shortcutPlatform
      }
      const key = buildComparableEditorFileKey(scope)
      const sig = `${file.worktreeId}\0${file.id}\0${file.filePath}\0${file.relativePath}`
      next.set(key, sig)
      if (held.get(key) !== sig) {
        emitWindowEvent({ kind: 'main' }, 'dirtyBufferLease.acquire', {
          ...scope,
          worktreeId: file.worktreeId,
          fileId: file.id,
          relativePath: file.relativePath
        })
      }
    }
    held.forEach((_sig, key) => {
      if (!next.has(key)) {
        release(key)
      }
    })
    held = next
  }

  syncLeases(useAppStore.getState())
  const stop = useAppStore.subscribe((state, prev) => {
    if (state.openFiles !== prev.openFiles || state.editorDrafts !== prev.editorDrafts) {
      syncLeases(state)
    }
  })
  return () => {
    stop()
    held.forEach((_sig, key) => release(key))
    held.clear()
  }
}
