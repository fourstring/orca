import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { useAppStore } from '@/store/index'
import { diffReadSourceKey } from '../diff/monaco-view/diff-viewer-target-freshness'

export function inFlightDiffKey(
  file: OpenFile,
  connectionId: string | undefined,
  compareAgainstHead = false
): string {
  return JSON.stringify([
    connectionId,
    file.worktreeId,
    file.diffSource,
    compareAgainstHead,
    file.filePath,
    file.relativePath,
    file.branchOldPath,
    file.branchCompare?.baseOid,
    file.branchCompare?.mergeBase,
    file.branchCompare?.headOid,
    file.commitCompare?.parentOid,
    file.commitCompare?.commitOid
  ])
}

export function findEditModeDiffReplacement(
  file: OpenFile,
  sourceKey: string | undefined
): OpenFile | null {
  if (file.mode !== 'edit') {
    return null
  }
  const latest = useAppStore.getState()
  const current = latest.openFiles.find((item) => item.id === file.id) ?? file
  return current.mode === 'edit' && diffReadSourceKey(latest, current) !== sourceKey
    ? current
    : null
}
