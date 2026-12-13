import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { getRuntimeEnvironmentRevision } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { resolveInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import {
  focusedInlineChatEditor,
  isInlineChatFrontOwner
} from '@/components/inline-chat/inline-chat-editor-owner'
import type { AppState } from '../../types'
import { buildInlineChatFileResolutionKey } from './inline-chat-store-keys'
import type {
  InlineChatFloatingDraftWindowState,
  InlineChatFloatingWindowState,
  InlineChatSurfaceKind
} from './inline-chat-store-types'

type SourceTarget = Pick<
  InlineChatFloatingWindowState,
  'fileId' | 'filePath' | 'hostId' | 'worktree' | 'viewTarget' | 'surfaceKind'
>

export type InlineChatDraftSource = {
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
  pairingRevision?: number
) {
  let found: InlineChatDraftSource | undefined
  for (const source of sources) {
    if (
      source.key !== key ||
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
    owner.revision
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
    const ambiguous =
      viewStateId === null &&
      state.unifiedTabsByWorktree[next.worktreeId]?.some(
        (tab) => tab.entityId === fileId && tab.id !== front?.tabId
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
              'Inline chat is open in another pane. Return to that pane to continue or close it there.'
            )
          : translate(
              'inlineChat.focusPane',
              'Focus the pane with your selection and open Inline chat again.'
            )
      )
      return null
    }
    if (!remembered && front?.tabId && next.mode === 'draft') {
      const path = state.getKnownWorktreeById(next.worktreeId, next.hostId)?.path
      const source = inlineChatDraftOwner(state, next)
      if (path && source) {
        next = {
          ...next,
          rememberedOwner: { editorTabId: front.tabId, path, pairingRevision: source.revision }
        }
      }
    }
  }
  if (next.mode === 'draft' && !next.existingAnchorId && next.viewTarget.kind === 'index') {
    return { ...next, indexBaselineKey: readInlineChatDraftSource(state, next)?.baselineKey }
  }
  return next
}
