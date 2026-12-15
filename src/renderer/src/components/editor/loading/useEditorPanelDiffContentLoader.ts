import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { getEditorFileReadContext } from '@/lib/editor/file-operations/editor-file-operation-owner'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { useAppStore } from '@/store/index'
import {
  getRuntimeGitBranchDiff,
  getRuntimeGitCommitDiff,
  getRuntimeGitDiff
} from '@/runtime/source-control/git/runtime-git-diff-client'
import { getRuntimeGitScope } from '@/runtime/source-control/git/runtime-git-client-context'
import type {
  DiffContent,
  InFlightContentRead,
  OutstandingDiffRead
} from './editor-panel-content-types'
import { canUseChangesModeForFile } from '../view-mode/editor-panel-file-mode'
import type { EditorPanelContentLoadOptions } from '../external-changes/useEditorPanelExternalContentEvents'
import { stampCleanTabDiskBaseline } from '../external-changes/editor-clean-tab-disk-baseline'
import { translate } from '@/i18n/i18n'
import { isWslDistroNotRunningRefusal } from '../../../../../shared/remote-runtime/wsl-hosts/wsl-distro-not-running-refusal'
import { runWithFinally } from '@/lib/run-with-finally'
import {
  getGitDiffEncodingOptions,
  gitDiffEncodingKey
} from '../../../../../shared/git/diff/git-diff-encoding'
import { readHostVerifiedHeadShaForOpenFile } from '../diff/monaco-view/diff-viewer-inline-chat-state'
import { diffOriginalOldPath } from '../diff/monaco-view/diff-viewer-target-freshness'
import { getLargeDiffRenderLimit } from '../../../../../shared/source-control/diff/large-diff-render-limit'

const inFlightDiffReads = new Map<string, InFlightContentRead<DiffContent>>()

export type EditorPanelDiffContentLoader = (
  file: OpenFile | null,
  options?: EditorPanelContentLoadOptions
) => Promise<void>

type UseEditorPanelDiffContentLoaderParams = {
  diffReadGenerationCounterRef: MutableRefObject<number>
  diffReadGenerationRef: MutableRefObject<Record<string, number>>
  outstandingDiffReadsRef: MutableRefObject<Record<string, OutstandingDiffRead>>
  setDiffContents: Dispatch<SetStateAction<Record<string, DiffContent>>>
}

function inFlightDiffKey(
  file: OpenFile,
  connectionId: string | undefined,
  compareAgainstHead = false
): string {
  const branch =
    file.diffSource === 'branch' && file.branchCompare
      ? `${file.branchCompare.baseOid ?? ''}..${file.branchCompare.headOid ?? ''}::${file.branchOldPath ?? ''}`
      : ''
  const commit =
    file.diffSource === 'commit' && file.commitCompare
      ? `${file.commitCompare.parentOid ?? 'empty-tree'}..${file.commitCompare.commitOid}::${file.branchOldPath ?? ''}`
      : ''
  return `${connectionId ?? ''}::${file.diffSource ?? ''}::${compareAgainstHead ? 'head' : 'default'}::${file.filePath}::${file.branchOldPath ?? ''}::${branch}::${commit}`
}

export function useEditorPanelDiffContentLoader({
  diffReadGenerationCounterRef,
  diffReadGenerationRef,
  outstandingDiffReadsRef,
  setDiffContents
}: UseEditorPanelDiffContentLoaderParams): EditorPanelDiffContentLoader {
  return useCallback(
    async (file: OpenFile | null, options?: EditorPanelContentLoadOptions): Promise<void> => {
      if (!file || (file.mode === 'edit' && !canUseChangesModeForFile(file))) {
        return
      }
      const { settings } = useAppStore.getState()
      const encoding = getGitDiffEncodingOptions(
        settings?.diffFileEncoding,
        settings?.diffGuessFileEncoding
      )
      const encodingKey = gitDiffEncodingKey(encoding)
      const generation = diffReadGenerationCounterRef.current + 1
      diffReadGenerationCounterRef.current = generation
      diffReadGenerationRef.current[file.id] = generation
      outstandingDiffReadsRef.current[file.id] = { generation, encodingKey }
      const isCurrentRead = (): boolean => {
        const current = useAppStore.getState().settings
        return (
          diffReadGenerationRef.current[file.id] === generation &&
          gitDiffEncodingKey(
            getGitDiffEncodingOptions(current?.diffFileEncoding, current?.diffGuessFileEncoding)
          ) === encodingKey
        )
      }
      await runWithFinally(
        async () => {
          try {
            const worktreePath = file.filePath.slice(
              0,
              file.filePath.length - file.relativePath.length - 1
            )
            const branchCompare =
              file.branchCompare?.baseOid &&
              file.branchCompare.headOid &&
              file.branchCompare.mergeBase
                ? file.branchCompare
                : null
            const commitCompare = file.commitCompare?.commitOid ? file.commitCompare : null
            const state = useAppStore.getState()
            const { connectionId, target: fileTarget } = getEditorFileReadContext(
              state,
              file,
              worktreePath
            )
            const gitScope = getRuntimeGitScope(fileTarget, connectionId)
            const effectiveDiffSource: typeof file.diffSource =
              file.mode === 'edit' ? 'unstaged' : file.diffSource
            const compareAgainstHead = file.mode === 'edit'
            const oldPath = diffOriginalOldPath(state, file)
            const context = {
              target: fileTarget,
              worktreeId: file.worktreeId,
              worktreePath,
              connectionId
            }
            const wake = options?.wakeWslDistro ? { wakeWslDistro: true } : undefined
            const readOptions = { ...wake, encoding }
            // A background reload must not join (and inherit the refusal of) a wake, or vice versa.
            const key = `${inFlightDiffKey(
              { ...file, diffSource: effectiveDiffSource, branchOldPath: oldPath ?? undefined },
              gitScope ?? undefined,
              compareAgainstHead
            )}${wake ? '::wake' : ''}::${encodingKey}`
            const registeredRead = inFlightDiffReads.get(key)
            if (
              options?.force &&
              (options.externalEventGeneration === undefined ||
                registeredRead?.externalEventGeneration !== options.externalEventGeneration)
            ) {
              // Forced reloads must bypass deduped reads that predate external changes.
              inFlightDiffReads.delete(key)
            }
            let pending = inFlightDiffReads.get(key)
            if (!pending) {
              const promise: Promise<DiffContent> =
                effectiveDiffSource === 'commit'
                  ? commitCompare
                    ? getRuntimeGitCommitDiff(
                        context,
                        {
                          commitOid: commitCompare.commitOid,
                          parentOid: commitCompare.parentOid,
                          filePath: file.relativePath,
                          oldPath: file.branchOldPath
                        },
                        readOptions
                      )
                    : Promise.reject(new Error('Missing commit comparison for diff tab.'))
                  : effectiveDiffSource === 'branch' && branchCompare
                    ? getRuntimeGitBranchDiff(
                        context,
                        {
                          compare: {
                            baseRef: branchCompare.baseRef,
                            baseOid: branchCompare.baseOid!,
                            headOid: branchCompare.headOid!,
                            mergeBase: branchCompare.mergeBase!
                          },
                          filePath: file.relativePath,
                          oldPath: file.branchOldPath
                        },
                        readOptions
                      )
                    : getRuntimeGitDiff(
                        context,
                        {
                          filePath: file.relativePath,
                          staged: effectiveDiffSource === 'staged',
                          compareAgainstHead,
                          ...(effectiveDiffSource === 'staged' && file.branchOldPath
                            ? { oldPath: file.branchOldPath }
                            : {})
                        },
                        readOptions
                      )
              const read =
                compareAgainstHead && oldPath
                  ? Promise.all([
                      promise,
                      getRuntimeGitDiff(
                        context,
                        { filePath: file.relativePath, staged: true, oldPath },
                        readOptions
                      )
                    ]).then(([live, staged]): DiffContent => {
                      if (live.kind !== 'text' || live.largeDiffRenderLimit?.limited) {
                        return live
                      }
                      if (staged.kind !== 'text') {
                        return staged
                      }
                      if (staged.largeDiffRenderLimit?.limited) {
                        return { ...live, largeDiffRenderLimit: staged.largeDiffRenderLimit }
                      }
                      const renamed = { ...live, originalContent: staged.originalContent }
                      const limit = getLargeDiffRenderLimit(renamed)
                      return limit.limited ? { ...renamed, largeDiffRenderLimit: limit } : renamed
                    })
                  : promise
              pending = { externalEventGeneration: options?.externalEventGeneration, promise: read }
              inFlightDiffReads.set(key, pending)
              queueMicrotask(() => {
                if (inFlightDiffReads.get(key) === pending) {
                  inFlightDiffReads.delete(key)
                }
              })
            }
            const usesDynamicHead =
              compareAgainstHead ||
              effectiveDiffSource === 'staged' ||
              effectiveDiffSource === 'unstaged'
            const headShaAtStart = usesDynamicHead
              ? readHostVerifiedHeadShaForOpenFile(useAppStore.getState(), file)
              : null
            const result = await pending.promise
            if (!isCurrentRead()) {
              return
            }
            const headShaAtEnd = usesDynamicHead
              ? readHostVerifiedHeadShaForOpenFile(useAppStore.getState(), file)
              : null
            const headMovedMidFlight =
              usesDynamicHead && headShaAtStart !== null && headShaAtEnd !== headShaAtStart
            setDiffContents((prev) => ({
              ...prev,
              [file.id]: {
                ...result,
                encodingKey,
                loadedRelativePath: file.relativePath,
                loadedOldPath: oldPath,
                ...(usesDynamicHead ? { loadedHeadSha: headShaAtStart } : {}),
                ...(headMovedMidFlight ? { isStale: true } : {})
              }
            }))
            // Why: an unstaged diff saves its modified side to the working-tree file, so that side is its baseline.
            if (
              file.diffSource === 'unstaged' &&
              result.kind === 'text' &&
              result.largeDiffRenderLimit === undefined
            ) {
              stampCleanTabDiskBaseline(
                file.id,
                { content: result.modifiedContent, isBinary: false },
                result.modifiedUtf8DiskSignature
              )
            }
          } catch (err) {
            if (!isCurrentRead()) {
              return
            }
            setDiffContents((prev) => {
              // A poll's reload refused for a stopped WSL distro keeps the diff already shown.
              if (prev[file.id] && isWslDistroNotRunningRefusal(err)) {
                return prev
              }
              const message = translate(
                'auto.components.editor.EditorPanel.diffLoadError',
                'Error loading diff: {{error}}',
                {
                  error: String(err)
                }
              )
              return {
                ...prev,
                [file.id]: {
                  kind: 'text',
                  originalContent: '',
                  modifiedContent: message,
                  loadError: message,
                  originalIsBinary: false,
                  modifiedIsBinary: false
                }
              }
            })
          }
        },
        () => {
          if (outstandingDiffReadsRef.current[file.id]?.generation === generation) {
            delete outstandingDiffReadsRef.current[file.id]
          }
        }
      )
    },
    [diffReadGenerationCounterRef, diffReadGenerationRef, outstandingDiffReadsRef, setDiffContents]
  )
}
