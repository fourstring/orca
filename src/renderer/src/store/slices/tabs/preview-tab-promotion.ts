import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { resolveLayoutAuthority } from '@/runtime/workspace-layout/commands/editor-layout-authority'
import { requestLayoutFrameResync } from '@/runtime/workspace-layout/frames/layout-frame-position'
import {
  previewProtected,
  protectPreview,
  warnEditorIntentUnconfirmed
} from '../editor/tabs/editor-preview-protection'
import { sendLayoutApply } from '@/runtime/workspace-layout/commands/layout-apply-send'
import type { AppState } from '../../types'
import { patchTab } from './tab-group-state'

type OwnerState = Parameters<typeof sendLayoutApply>[0] &
  Partial<Pick<AppState, 'getTab' | 'openFiles'>>
type TabsState = Pick<AppState, 'unifiedTabsByWorktree'>
type SetTabs = (update: (state: TabsState) => Partial<TabsState>) => void

/** Ends a tab's preview in the window's own copy; main stores the flag only while it is true. */
function endPreviewHere(set: SetTabs, tabId: string): void {
  set((state) => patchTab(state.unifiedTabsByWorktree, tabId, { isPreview: undefined }) ?? {})
}

/** Whether the window ends a preview in its own copy: always with the switch off. */
export function endsPreviewHere(state: OwnerState, worktreeId: string): boolean {
  return resolveLayoutAuthority(state, worktreeId).kind === 'legacyMirror'
}

/** Asks main to promote the tabs it owns; the frame that answers clears their flag. */
export function promotePreviewTabsThroughLayoutOwner(
  state: OwnerState,
  set: SetTabs,
  tabs: readonly Pick<Tab, 'id' | 'worktreeId'>[]
): void {
  for (const tab of tabs) {
    const shown = state.getTab?.(tab.id)
    const file = shown && state.openFiles?.find((entry) => entry.id === shown.entityId)
    const owner = resolveLayoutAuthority(state, tab.worktreeId, file ?? undefined)
    if (owner.kind === 'legacyMirror') {
      if (shown?.isPreview && shown.worktreeId === tab.worktreeId) {
        endPreviewHere(set, tab.id)
      }
      continue
    }
    if (previewProtected(tab)) {
      continue
    }
    const finish = protectPreview(tab)
    const reconcile = (): void => {
      const current = state.getTab?.(tab.id)
      if (current && current.worktreeId === tab.worktreeId && !current.isPreview) {
        finish(true)
        return
      }
      finish(false)
      warnEditorIntentUnconfirmed()
      requestLayoutFrameResync(owner.kind === 'server' ? owner.route.environmentId : undefined)
    }
    const sent =
      owner.kind !== 'unavailable' &&
      sendLayoutApply(
        state,
        tab.worktreeId,
        { type: 'promotePreviewTab', tabId: tab.id },
        {
          apply: reconcile,
          asToday: () => {
            finish(true)
            endPreviewHere(set, tab.id)
          },
          refused: reconcile
        }
      )
    if (!sent) {
      reconcile()
    }
  }
}
