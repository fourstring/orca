import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { getEditorFileReadContext } from '@/lib/editor/file-operations/editor-file-operation-owner'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { useAppStore } from '@/store/index'
import { findWorktreeById } from '@/store/github/refresh/worktree-refresh'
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
import { readIpcErrorDetail } from '@/runtime/errors/ipc-error'
import {
  getGitDiffEncodingOptions,
  gitDiffEncodingKey
} from '../../../../../shared/git/diff/git-diff-encoding'
import { findTaskFolderGitMemberForPath } from '../../../../../shared/project/task-folder/task-folder-git-member-path'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { readHostVerifiedHeadShaForOpenFile } from '../diff/monaco-view/diff-viewer-inline-chat-state'
import {
  diffOriginalOldPath,
  diffReadSourceKey
} from '../diff/monaco-view/diff-viewer-target-freshness'
import { findEditModeDiffReplacement, inFlightDiffKey } from './editor-panel-diff-read-key'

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

export function useEditorPanelDiffContentLoader({
  diffReadGenerationCounterRef,
  diffReadGenerationRef,
  outstandingDiffReadsRef,
  setDiffContents
}: UseEditorPanelDiffContentLoaderParams): EditorPanelDiffContentLoader {
  return useCallback(
    async function load(
      file: OpenFile | null,
      options?: EditorPanelContentLoadOptions
    ): Promise<void> {
      if (!file || (file.mode === 'edit' && !canUseChangesModeForFile(file))) {
        return
      }
      const state = useAppStore.getState()
      const { settings } = state
      const encoding = getGitDiffEncodingOptions(
        settings?.diffFileEncoding,
        settings?.diffGuessFileEncoding
      )
      const encodingKey = gitDiffEncodingKey(encoding)
      const generation = diffReadGenerationCounterRef.current + 1
      diffReadGenerationCounterRef.current = generation
      diffReadGenerationRef.current[file.id] = generation
      const oldPath = diffOriginalOldPath(state, file)
      const sourceKey = file.mode === 'edit' ? diffReadSourceKey(state, file, oldPath) : undefined
      outstandingDiffReadsRef.current[file.id] = { sourceKey, generation, encodingKey }
      const replacement = () => findEditModeDiffReplacement(file, sourceKey)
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
            const { connectionId, target: fileTarget } = getEditorFileReadContext(
              state,
              file,
              worktreePath
            )
            // Why: a Task Folder tab's path is relative to the folder root; Git must run in the member repo holding it.
            const taskFolderMember =
              fileTarget.kind === 'local'
                ? findTaskFolderGitMemberForPath(
                    findWorktreeById(state, file.worktreeId, LOCAL_EXECUTION_HOST_ID)
                      ?.taskFolderMembers,
                    file.filePath
                  )
                : null
            const gitScope = getRuntimeGitScope(fileTarget, connectionId)
            const effectiveDiffSource: typeof file.diffSource =
              file.mode === 'edit' ? 'unstaged' : file.diffSource
            const compareAgainstHead = file.mode === 'edit'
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
            )}${wake ? '::wake' : ''}::${encodingKey}::${sourceKey ?? ''}`
            const registeredRead = inFlightDiffReads.get(key)
            if (
              options?.force &&
              !(
                sourceKey &&
                registeredRead &&
                options.externalEventGeneration === undefined &&
                registeredRead.externalEventGeneration === undefined
              ) &&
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
                        taskFolderMember
                          ? {
                              target: fileTarget,
                              worktreeId: null,
                              worktreePath: taskFolderMember.checkoutPath,
                              connectionId
                            }
                          : context,
                        {
                          filePath: taskFolderMember?.relativePath ?? file.relativePath,
                          staged: effectiveDiffSource === 'staged',
                          compareAgainstHead,
                          ...((compareAgainstHead || effectiveDiffSource === 'staged') && oldPath
                            ? { oldPath }
                            : {})
                        },
                        taskFolderMember
                          ? { ...readOptions, taskFolderWorktreeId: file.worktreeId }
                          : readOptions
                      )
              pending = { externalEventGeneration: options?.externalEventGeneration, promise }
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
            const newerFile = replacement()
            if (newerFile) {
              return await load(newerFile, options)
            }
            const headShaAtEnd = usesDynamicHead
              ? readHostVerifiedHeadShaForOpenFile(useAppStore.getState(), file)
              : null
            const headMovedMidFlight =
              !result.submoduleRoot && headShaAtStart !== null && headShaAtEnd !== headShaAtStart
            const loadedHeadSha =
              compareAgainstHead || effectiveDiffSource === 'staged' || result.submoduleRoot
                ? (result.headSha ?? null)
                : headShaAtStart
            setDiffContents((prev) => ({
              ...prev,
              [file.id]: {
                ...result,
                encodingKey,
                loadedRelativePath: file.relativePath,
                loadedOldPath: oldPath,
                loadedSourceKey: sourceKey,
                ...(usesDynamicHead ? { loadedHeadSha } : {}),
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
            const newerFile = replacement()
            if (newerFile) {
              return load(newerFile, options)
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
                  error: readIpcErrorDetail(err) ?? String(err)
                }
              )
              return {
                ...prev,
                [file.id]: {
                  kind: 'text',
                  originalContent: '',
                  modifiedContent: message,
                  loadError: message,
                  loadedSourceKey: sourceKey,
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
