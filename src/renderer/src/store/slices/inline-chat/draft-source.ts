import { toast } from 'sonner'
import { resolveVerifiedInlineChatHostId } from '@/components/editor/agent-selection/inline-chat-selection-host-verification'
import { deriveCombinedSectionTarget } from '@/components/editor/agent-selection/inline-chat-view-target-derivation'
import { translate } from '@/i18n/i18n'
import { ownWorkspaceValues } from '@/lib/workspace/ownership/own-workspace-entries'
import { getRuntimeEnvironmentRevision } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { resolveInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import {
  focusedInlineChatEditor,
  isInlineChatFrontOwner,
  resolveInlineChatTabWorkspaceId
} from '@/components/inline-chat/drawer-floating-guard'
import type { AppState } from '../../types'
import type { CurrentInlineChatSectionState } from './inline-chat-store-field-lists'
import {
  buildInlineChatFileResolutionKey,
  normalizeInlineChatFileKeyPath,
  serializeInlineChatViewTargetKey,
  sameSectionOwner,
  type InlineChatSectionOwner
} from './store-keys'
import type {
  InlineChatFloatingDraftWindowState,
  InlineChatFloatingWindowState,
  InlineChatSurfaceKind
} from './store-types'

type SourceTarget = Pick<
  InlineChatFloatingWindowState,
  'fileId' | 'filePath' | 'hostId' | 'worktree' | 'viewTarget' | 'surfaceKind'
>

export type InlineChatDraftSource = {
  fileRepoHeadSha?: string
  section?: InlineChatSectionOwner
  indexOid?: string | null
  liveText?: string
  dirty?: boolean
  key: string
  surfaceKind: InlineChatSurfaceKind
  viewStateId: string
  absolutePath: string
  pairingRevision?: number
  baselineText?: string
  baselineKey?: string | null
}

const sources = new Set<InlineChatDraftSource>()
const listeners = new Set<() => void>()

export function inlineChatSourceKey(target: SourceTarget) {
  const surface = target.surfaceKind === 'monaco-diff-modified' ? 'monaco-file' : target.surfaceKind
  return `${target.fileId}\0${surface}\0${buildInlineChatFileResolutionKey(target)}`
}

export function isCurrentInlineChatSection(
  state: CurrentInlineChatSectionState,
  owner: SourceTarget & { section?: InlineChatSectionOwner; worktreeId: string }
) {
  const { section, viewTarget, worktreeId, hostId, fileId, filePath } = owner
  if (!section || viewTarget.kind === 'commit') {
    return true
  }
  const file = state.openFiles.find((item) => item.id === fileId && item.worktreeId === worktreeId)
  if (
    !file ||
    !section.area ||
    !section.path ||
    normalizeInlineChatFileKeyPath(section.path) !== normalizeInlineChatFileKeyPath(filePath) ||
    resolveVerifiedInlineChatHostId(state, worktreeId, file) !== hostId
  ) {
    return false
  }
  const side = owner.surfaceKind === 'monaco-diff-original' ? 'original' : 'modified'
  const { area, fileRepoHeadSha } = section
  const current = deriveCombinedSectionTarget(state, file, side, area, fileRepoHeadSha)
  return (
    !!current &&
    serializeInlineChatViewTargetKey(current) === serializeInlineChatViewTargetKey(viewTarget)
  )
}

export function subscribeInlineChatSources(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function registerInlineChatSources(mounted: InlineChatDraftSource[]) {
  for (const source of mounted) {
    sources.add(source)
  }
  listeners.forEach((listener) => listener())
  return () => {
    for (const source of mounted) {
      sources.delete(source)
    }
    listeners.forEach((listener) => listener())
  }
}

export function findInlineChatSource(
  key: string,
  absolutePath: string | undefined,
  viewStateId: string | null,
  pairingRevision?: number,
  section?: InlineChatSectionOwner
) {
  let found: InlineChatDraftSource | undefined
  for (const source of sources) {
    if (
      source.key !== key ||
      (section && !sameSectionOwner(section, source.section)) ||
      source.absolutePath !== absolutePath ||
      source.pairingRevision !== pairingRevision ||
      source.viewStateId !== viewStateId
    ) {
      continue
    }
    if (found) {
      return undefined
    }
    found = source
  }
  return found
}

export function inlineChatDraftOwner(state: AppState, draft: InlineChatFloatingDraftWindowState) {
  const { fileId, hostId } = draft
  const front = focusedInlineChatEditor(state)
  if (!fileId || !isInlineChatFrontOwner(front, draft, fileId)) {
    return undefined
  }
  const target = resolveInlineChatRpcTarget(hostId)
  if (!target) {
    return undefined
  }
  let revision: number | undefined
  if (target.kind === 'environment') {
    const environment = state.runtimeEnvironments.find((entry) => entry.id === target.environmentId)
    revision = getRuntimeEnvironmentRevision(target.environmentId)
    if (!environment || revision !== (environment.pairingRevision ?? environment.createdAt)) {
      return undefined
    }
  }
  return { viewStateId: front?.tabId ?? fileId, revision }
}

export function readInlineChatDraftSource(
  state: AppState,
  draft: InlineChatFloatingDraftWindowState
) {
  const { fileId, worktreeId } = draft
  const owner = inlineChatDraftOwner(state, draft)
  if (!owner) {
    return undefined
  }
  const file = state.openFiles.find(
    (entry) => entry.id === fileId && entry.worktreeId === worktreeId
  )
  return findInlineChatSource(
    inlineChatSourceKey(draft),
    file?.filePath,
    owner.viewStateId,
    owner.revision,
    draft.section
  )
}

export function admitInlineChatWindow(
  state: AppState,
  owner: InlineChatFloatingWindowState | null,
  next: InlineChatFloatingWindowState,
  viewStateId?: string | null
): InlineChatFloatingWindowState | null {
  const { fileId } = next
  const previous = fileId && owner?.fileId === fileId ? owner : null
  const remembered = previous?.rememberedOwner
  if (fileId && (viewStateId !== undefined || remembered?.editorTabId)) {
    const front = focusedInlineChatEditor(state)
    const tabWorkspaceId =
      next.tabWorkspaceId ??
      resolveInlineChatTabWorkspaceId(state, fileId, next.hostId, next.worktreeId, viewStateId)
    if (tabWorkspaceId && tabWorkspaceId !== next.tabWorkspaceId) {
      next = { ...next, tabWorkspaceId }
    }
    const ambiguous =
      viewStateId === null &&
      ownWorkspaceValues(state.unifiedTabsByWorktree).some((tabs) =>
        tabs?.some((tab) => tab.entityId === fileId && tab.id !== front?.tabId)
      )
    if (
      ambiguous ||
      ((viewStateId || remembered?.editorTabId) && !isInlineChatFrontOwner(front, next, fileId)) ||
      (viewStateId && viewStateId !== (front?.tabId ?? fileId)) ||
      (previous &&
        (previous.hostId !== next.hostId ||
          previous.worktree !== next.worktree ||
          (remembered?.editorTabId && !isInlineChatFrontOwner(front, previous, fileId))))
    ) {
      toast.warning(
        previous
          ? translate(
              'inlineChat.paneConflict',
              'Quick chat is open in another pane. Return to that pane to continue or close it there.'
            )
          : translate(
              'inlineChat.focusPane',
              'Focus the pane with your selection and open Quick chat again.'
            )
      )
      return null
    }
    if (!remembered && front?.tabId && next.mode === 'draft') {
      const path = state.getKnownWorktreeById(next.worktreeId, next.hostId)?.path
      const source = inlineChatDraftOwner(state, next)
      if (path && source) {
        const placement = front.workspace !== next.worktreeId ? front.workspace : undefined
        next = {
          ...next,
          ...(placement ? { tabWorkspaceId: placement } : {}),
          rememberedOwner: {
            editorTabId: front.tabId,
            ...(placement ? { tabWorkspaceId: placement } : {}),
            path,
            pairingRevision: source.revision
          }
        }
      }
    }
  }
  if (next.mode === 'draft' && !next.existingAnchorId && next.viewTarget.kind !== 'commit') {
    const source = readInlineChatDraftSource(state, next)
    if (next.proof) {
      const { baselineKey, pairingRevision } = source ?? {}
      next = { ...next, proof: { ...next.proof, baselineKey, pairingRevision } }
    }
    if (source?.section && !next.section) {
      next = { ...next, section: source.section }
    }
    if (next.viewTarget.kind === 'index') {
      const expectedIndexOid = source?.section?.indexOid ?? source?.indexOid ?? undefined
      return { ...next, indexBaselineKey: source?.baselineKey, expectedIndexOid }
    }
  }
  return next
}

export {
  selectScopedEditorDraftsForOpenFile,
  type ScopedEditorDraftsStoreState
} from './scoped-editor-drafts'
