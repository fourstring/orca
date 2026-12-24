import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { hasPendingEditorBufferChange } from '@/components/editor/save/flush/editor-pending-flush'
import { sameEditorResource } from '../../../../../../shared/workspace-layout/editor-tabs/editor-resource-identity'
import type { Tab } from '../../../../../../shared/workspace-layout/tab-groups/tab-types'
import type { AppState } from '../../../types'
import { editorBufferSiblingViewIds } from '../buffers/editor-buffer-views'
import { isDirtyEditorBufferSide } from '../buffers/editor-buffer-join'
import type { OpenFile } from '../types/open-file'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'

type BufferState = Pick<AppState, 'openFiles'> &
  Partial<
    Pick<
      AppState,
      | 'editorBufferIdOf'
      | 'editorBufferViews'
      | 'editorBuffers'
      | 'editorDrafts'
      | 'editorBufferDetached'
    >
  >

function editable(file: OpenFile): boolean {
  return file.mode === 'edit' || (file.mode === 'diff' && file.diffSource === 'unstaged')
}

export function relatedEditorViews(state: BufferState, file: OpenFile): OpenFile[] {
  const index = state.editorBufferIdOf &&
    state.editorBufferViews && {
      editorBufferIdOf: state.editorBufferIdOf,
      editorBufferViews: state.editorBufferViews
    }
  const ids = new Set(index ? editorBufferSiblingViewIds(index, file.id) : [file.id])
  return state.openFiles.filter(
    (other) =>
      ids.has(other.id) ||
      (editable(file) &&
        editable(other) &&
        getOpenFileExecutionHostId(file) === getOpenFileExecutionHostId(other) &&
        sameEditorResource(file, other, getOpenFileExecutionHostId(file)))
  )
}

export function hasUnsavedEditorView(state: BufferState, file: OpenFile): boolean {
  const record = state.editorBuffers?.[state.editorBufferIdOf?.[file.id] ?? file.id] ?? file
  if (file.isDirty || isDirtyEditorBufferSide({ record, draft: state.editorDrafts?.[file.id] })) {
    return true
  }
  if (!state.editorBufferIdOf || !state.editorBufferViews) {
    return false
  }
  const index = {
    editorBufferIdOf: state.editorBufferIdOf,
    editorBufferViews: state.editorBufferViews
  }
  return hasPendingEditorBufferChange(index, file.id)
}

type PreviewRef = Pick<Tab, 'worktreeId' | 'id'> & Partial<Pick<Tab, 'groupId' | 'entityId'>>
const protectionKey = (tab: PreviewRef) => `${tab.worktreeId}\0${tab.id}`
const protectedTabs = new Map<string, { tab: PreviewRef; sending: boolean }>()
const pendingOpens = new Set<PreviewRef & { replacement?: string }>()
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((listener) => listener())

export function previewProtected(tab: PreviewRef): boolean {
  return protectedTabs.has(protectionKey(tab))
}

export function releasePreviewProtection(tab: PreviewRef): void {
  if (protectedTabs.delete(protectionKey(tab))) {
    notify()
  }
}

export function protectPreview(tab: PreviewRef): (confirmed: boolean) => void {
  const key = protectionKey(tab)
  const request = { tab, sending: true }
  protectedTabs.set(key, request)
  return (confirmed) => {
    if (protectedTabs.get(key) === request) {
      request.sending = false
      if (confirmed) {
        releasePreviewProtection(tab)
      }
    }
  }
}

export function reconcilePreview(tab: Tab, snapshot: boolean): void {
  const key = protectionKey(tab)
  const request = protectedTabs.get(key)
  if (request && (!tab.isPreview || (snapshot && !request.sending))) {
    releasePreviewProtection(tab)
  }
}

export function trackEditorOpen(
  worktreeId: string,
  id: string,
  groupId?: string,
  replacement?: string
): () => void {
  const entry = { worktreeId, id, groupId, replacement }
  pendingOpens.add(entry)
  return () => {
    if (pendingOpens.delete(entry)) {
      notify()
    }
  }
}

export function replacedByProposal(tab: Tab, current: readonly Tab[]): boolean {
  return [...pendingOpens].some(
    (open) =>
      open.worktreeId === tab.worktreeId &&
      open.groupId === tab.groupId &&
      open.id === tab.id &&
      current.some((next) => next.id === open.replacement && next.groupId === tab.groupId)
  )
}

export type EditorReleaseScope = {
  keys: ReadonlySet<string>
  tabIds?: readonly string[]
  groupIds?: readonly string[]
}

export function inEditorRelease(scope: EditorReleaseScope, tab: PreviewRef): boolean {
  return (
    scope.keys.has(tab.worktreeId) &&
    ((!scope.tabIds?.length && !scope.groupIds?.length) ||
      scope.tabIds?.includes(tab.id) === true ||
      (!!tab.groupId && scope.groupIds?.includes(tab.groupId) === true))
  )
}

export function editorIntentsUnsettled(scope: EditorReleaseScope): boolean {
  return (
    [...pendingOpens].some((tab) => inEditorRelease(scope, tab)) ||
    [...protectedTabs.values()].some(({ tab }) => inEditorRelease(scope, tab))
  )
}

export function waitForEditorIntents(scope: EditorReleaseScope, budgetMs: number): Promise<void> {
  if (!editorIntentsUnsettled(scope)) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      listeners.delete(check)
      resolve()
    }
    const check = () => {
      if (!editorIntentsUnsettled(scope)) {
        done()
      }
    }
    const timer = setTimeout(done, budgetMs)
    listeners.add(check)
  })
}

export function retireEditorIntents(
  keys: ReadonlySet<string>,
  entities: ReadonlySet<string>
): void {
  for (const { tab } of protectedTabs.values()) {
    if (keys.has(tab.worktreeId) || (tab.entityId && entities.has(tab.entityId))) {
      releasePreviewProtection(tab)
    }
  }
  for (const tab of pendingOpens) {
    if (keys.has(tab.worktreeId)) {
      pendingOpens.delete(tab)
    }
  }
  notify()
}

export function canReplaceEditorPreview(state: BufferState, tab: Tab): boolean {
  const file = state.openFiles.find((entry) => entry.id === tab.entityId)
  return (
    !!file &&
    !!tab.isPreview &&
    !tab.isPinned &&
    !previewProtected(tab) &&
    relatedEditorViews(state, file).every(
      (view) =>
        !view.externalMutation &&
        !view.pendingOwnerMigration &&
        !state.editorBufferDetached?.[view.id] &&
        !hasUnsavedEditorView(state, view)
    )
  )
}

export function warnEditorIntentUnconfirmed(): void {
  toast.warning(
    translate(
      'editor.layoutUnconfirmed',
      'Could not confirm the editor tab change. Check the workspace after reconnecting.'
    ),
    { id: 'editor-layout-unconfirmed' }
  )
}
