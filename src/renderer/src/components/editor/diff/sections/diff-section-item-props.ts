import type { ChangedFileOpenTarget } from '@/lib/files/open/changed-file-view'
import type { GitHubImageIntake } from '@/components/github/use-github-image-uploads'
import type { WorkspaceResource } from '@/lib/workspace/ownership/workspace-copy-owner'
import type { Dispatch, MutableRefObject, ReactNode, SetStateAction } from 'react'
import type { editor as monacoEditor } from 'monaco-editor'
import type { DecoratedDiffComment } from '../../../diff-comments/decorated-diff-comment'
import type { EditorSaveCallOptions } from '../../save/queue/editor-save-receipt'
import type { DiffSection } from './diff-section-types'
import type { EditorLineEnding } from '../../../../../../shared/editor/saving/editor-end-of-line'
import {
  createContext,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore
} from 'react'
import {
  getRuntimeEnvironmentRegistration,
  onRuntimeEnvironmentRevisionsPublished
} from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import {
  LOCAL_EXECUTION_HOST_ID,
  getRepoExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import { composeWorktreeId } from '../../../../../../shared/worktree/id'
import { isWorktreeRetiredByRemoval } from '../../../../../../shared/worktree/removal/removal-visibility'
import type { PRFilesCombinedDiffViewerProps } from '@/components/github/pr-file-diff-mapping'
import {
  isSoleOwnerWorktreeForHost,
  normalizeValidGitCommitSha
} from '../../agent-selection/inline-chat-view-target-derivation'
import {
  canonicalHostIdForKnownWorktree,
  normalizeWorktreePathForComparison,
  resolveVerifiedInlineChatHostId
} from '../../agent-selection/inline-chat-selection-host-verification'
import { appStoreActions } from '@/store/actions'
import { useAppStoreFields } from '@/store/use-app-store-keys'
import type { AppState } from '@/store/types'
import {
  normalizeInlineChatWorktreeSelector,
  resolveInlineChatRpcTarget
} from '@/runtime/inline-chat/inline-chat-rpc-target'
import { getRuntimeGitCommitCompare } from '@/runtime/source-control/git/runtime-git-diff-client'
import { isGitRepoKind } from '../../../../../../shared/repository/repo-kind'
import { COMBINED_DIFF_VIEWPORT_SELECTOR } from '../../combined-diff/scroll-viewport/combined-diff-viewport'

export { CombinedDiffRevealContext, usePendingSectionReveal } from './diff-section-reveal-context'

type PRSource = Pick<
  PRFilesCombinedDiffViewerProps,
  'repoId' | 'repoPath' | 'sourceContext' | 'headSha' | 'baseSha'
>

const PR_DIFF_BACKING_FIELDS = [
  'repos',
  'worktreesByRepo',
  'detectedWorktreesByRepo',
  'folderWorkspaces'
] as const

function resolvePRDiffBacking(
  state: Pick<AppState, (typeof PR_DIFF_BACKING_FIELDS)[number] | 'getKnownWorktreeById'>,
  source: PRSource
) {
  const { repoId, repoPath, sourceContext } = source
  if (
    !repoId ||
    !repoPath ||
    (sourceContext &&
      (sourceContext.provider !== 'github' ||
        (sourceContext.repoId && sourceContext.repoId !== repoId)))
  ) {
    return null
  }
  const worktreeId = composeWorktreeId(repoId, repoPath)
  const hostId = sourceContext?.hostId ?? resolveVerifiedInlineChatHostId(state, worktreeId)
  if (
    !hostId ||
    (!sourceContext &&
      (hostId !== LOCAL_EXECUTION_HOST_ID ||
        !isSoleOwnerWorktreeForHost(state, worktreeId, hostId)))
  ) {
    return null
  }
  const target = resolveInlineChatRpcTarget(hostId)
  const workspace = state.getKnownWorktreeById(worktreeId, hostId)
  const repo = state.repos.find(
    (row) => row.id === repoId && getRepoExecutionHostId(row) === hostId
  )
  if (
    !target ||
    !repo ||
    !isGitRepoKind(repo) ||
    repo.connectionId ||
    !workspace ||
    workspace.repoId !== repoId ||
    canonicalHostIdForKnownWorktree(workspace) !== hostId ||
    isWorktreeRetiredByRemoval(workspace) ||
    normalizeWorktreePathForComparison(workspace.path) !==
      normalizeWorktreePathForComparison(repoPath)
  ) {
    return null
  }
  const runtimeEnvironmentId = target.kind === 'environment' ? target.environmentId : null
  if (resolveVerifiedInlineChatHostId(state, worktreeId, { runtimeEnvironmentId }) !== hostId) {
    return null
  }
  return hostId
}

type PRDiffScope = {
  worktreePath: string
  worktreeSelector: string
  runtimeEnvironmentId: string | null
  headSha: string
  baseSha: string | null
  switchLayout: () => void
}

export const PRDiffInlineChatContext = createContext<PRDiffScope | null>(null)

export function useDiffSectionVisibility(
  setSectionRootNode?: (node: HTMLDivElement | null) => void
) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  const [visible, setVisible] = useState<HTMLDivElement | null>(null)
  // Without IntersectionObserver, a section inside a combined viewport always counts as visible.
  const [unobservedInViewport, setUnobservedInViewport] = useState(false)
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      setSectionRootNode?.(node)
      setRoot(node)
      setUnobservedInViewport(
        typeof IntersectionObserver === 'undefined' &&
          node?.closest(COMBINED_DIFF_VIEWPORT_SELECTOR) != null
      )
    },
    [setSectionRootNode]
  )
  useEffect(() => {
    const viewport = root?.closest<HTMLElement>(COMBINED_DIFF_VIEWPORT_SELECTOR)
    if (!root || !viewport || typeof IntersectionObserver === 'undefined') {
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1)
        setVisible(entry?.isIntersecting ? root : null)
      },
      { root: viewport, threshold: 0 }
    )
    observer.observe(root)
    return () => observer.disconnect()
  }, [root])
  return { ref, inViewport: root !== null && (unobservedInViewport || visible === root) }
}

export function usePRDiffInlineChat(
  source: PRSource,
  setSideBySide: (next: boolean) => void
): PRDiffScope | null {
  const hostId = useAppStoreFields(PR_DIFF_BACKING_FIELDS, (state) =>
    resolvePRDiffBacking(
      { ...state, getKnownWorktreeById: appStoreActions.getKnownWorktreeById },
      source
    )
  )
  const worktreeId = composeWorktreeId(source.repoId, source.repoPath)
  const registration = useSyncExternalStore(onRuntimeEnvironmentRevisionsPublished, () => {
    const target = hostId && resolveInlineChatRpcTarget(hostId)
    return target?.kind === 'environment'
      ? getRuntimeEnvironmentRegistration(target.environmentId)
      : null
  })
  const worktreePath = source.repoPath
  const headSha = normalizeValidGitCommitSha(source.headSha)
  const baseSha = normalizeValidGitCommitSha(source.baseSha)
  const context = useMemo(() => {
    const target = hostId && resolveInlineChatRpcTarget(hostId)
    return target && registration !== undefined && headSha && baseSha
      ? { target, worktreeId, worktreePath, headSha, baseSha, registration }
      : null
  }, [hostId, worktreeId, worktreePath, headSha, baseSha, registration])
  const [verified, setVerified] = useState<{ context: typeof context; base: boolean } | null>(null)
  useEffect(() => {
    if (!context) {
      return
    }
    let cancelled = false
    const verify = async (sha: string): Promise<boolean> => {
      const { summary } = await getRuntimeGitCommitCompare(context, sha)
      return summary.status === 'ready' && summary.commitOid === sha
    }
    void Promise.all([verify(context.headSha), verify(context.baseSha).catch(() => false)])
      .then(([head, base]) => {
        if (!cancelled && head) {
          setVerified({ context, base })
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [context])
  return context && verified?.context === context
    ? {
        worktreePath,
        worktreeSelector: normalizeInlineChatWorktreeSelector(context.worktreeId),
        runtimeEnvironmentId:
          context.target.kind === 'environment' ? context.target.environmentId : null,
        headSha: context.headSha,
        baseSha: verified.base ? context.baseSha : null,
        switchLayout: () => setSideBySide(true)
      }
    : null
}

export type DiffSectionItemProps = {
  section: DiffSection
  index: number
  isBranchMode: boolean
  sideBySide: boolean
  isDark: boolean
  sectionHeight: number | undefined
  worktreeId?: string
  workspaceRootPath?: string
  combinedDiffFileId?: string
  viewStateId?: string
  toggleSideBySide?: () => void
  isSurfaceVisible?: boolean
  /** The combined diff's tab; its review notes belong to the copy it names. */
  noteSource?: WorkspaceResource
  /** The combined diff tab's new-file line ending, read once for all its editable sections. */
  newModelLineEnding?: EditorLineEnding | null
  loadSection: (index: number) => void
  loadDeferredSection?: (index: number) => void
  retrySection: (index: number) => void
  toggleSection: (index: number) => void
  openSection: (index: number) => void
  openSectionTitle: string
  onOpenPreview?: (section: DiffSection, index: number) => void
  /** Where onOpenPreview puts this section's file; null hides the preview action. */
  previewTarget?: (section: DiffSection) => ChangedFileOpenTarget | null
  renderHeaderTrailingContent?: (section: DiffSection, index: number) => ReactNode
  imageUploadAddress?: GitHubImageIntake['address']
  onAddLineComment?: (
    section: DiffSection,
    args: { lineNumber: number; startLine?: number; body: string }
  ) => Promise<boolean>
  addLineCommentLabel?: string
  addLineCommentPlaceholder?: string
  inlineComments?: readonly DecoratedDiffComment[]
  getCommentableLineNumbers?: (section: DiffSection) => readonly number[] | undefined
  setSectionHeights: Dispatch<SetStateAction<Record<number, number>>>
  setSections: Dispatch<SetStateAction<DiffSection[]>>
  modifiedEditorsRef: MutableRefObject<Map<number, monacoEditor.IStandaloneCodeEditor>>
  /** `overwrite` comes only from the section's conflict bar. */
  handleSectionSaveRef: MutableRefObject<
    (index: number, mode?: 'overwrite', options?: EditorSaveCallOptions) => Promise<boolean | void>
  >
}
