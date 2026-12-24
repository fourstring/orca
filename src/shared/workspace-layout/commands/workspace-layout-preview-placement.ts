import { canReplacePreviewContentType } from '../tab-groups/tab-order'
import { editorFileKey, editorTabFile } from '../editor-tabs/workspace-layout-editor-tab-file'
import type { LayoutContentTab, WorkspaceLayoutModel } from '../workspace-layout-model'
import type {
  CommandOf,
  LayoutCommandResult,
  LayoutContext
} from '../workspace-layout-command-types'
import { placeNewTab, workspaceOrEmpty, type TabPlacement } from './workspace-layout-command-steps'
import { withWorkspace } from './workspace-layout-removal'
import { closeTabs } from './workspace-layout-tab-commands'

type RefusedClose = NonNullable<LayoutCommandResult['refused']>[number]

/** Place the new tab before closing its compatible preview so the group survives. Refuse the preview close normally for unsaved drafts, retaining both tabs. */
export function placeContentTab(
  model: WorkspaceLayoutModel,
  key: string,
  tab: LayoutContentTab,
  placement: TabPlacement & Pick<CommandOf<'openEditorTab'>, 'dirtyTabIds' | 'expectedPreview'>,
  context: LayoutContext
): { model: WorkspaceLayoutModel; refused: RefusedClose[] } {
  const workspace = workspaceOrEmpty(model, key)
  // A host's open names no group; a window's names one from main's own frame.
  const group =
    workspace.groups.find((entry) => entry.id === placement.groupId) ?? workspace.groups[0]
  const candidates = tab.isPreview
    ? workspace.tabs.filter(
        (entry) =>
          entry.isPreview &&
          group?.tabOrder.includes(entry.id) &&
          canReplacePreviewContentType(tab.kind, entry.kind)
      )
    : []
  const expected = placement.expectedPreview
  const candidate = expected ? candidates.find((entry) => entry.id === expected.tabId) : undefined
  const file =
    candidate &&
    (workspace.editorViews?.[candidate.id]?.file ?? editorTabFile(workspace, candidate.entityId))
  const dirty =
    candidate &&
    (placement.dirtyTabIds?.includes(candidate.id) ||
      (file && context.editorDrafts?.[editorFileKey(file)]?.dirtyDraftContent !== undefined))
  const preview =
    expected &&
    candidate &&
    !candidate.isPinned &&
    !dirty &&
    group?.id === expected.groupId &&
    placement.groupId === expected.groupId &&
    candidate.id === expected.tabId &&
    candidate.entityId === expected.entityId &&
    context.visibility?.group?.(expected.groupId) !== false &&
    context.visibility?.tab(candidate) !== false
      ? candidate
      : undefined
  if (!preview && (expected || candidates.length > 0)) {
    tab = { ...tab }
    delete tab.isPreview
  }
  const placed = withWorkspace(
    model,
    key,
    placeNewTab(
      workspace,
      key,
      tab,
      {
        groupId: group?.id ?? placement.groupId,
        afterTabId: placement.afterTabId,
        index: placement.index
      },
      context,
      preview?.id
    )
  )
  if (!preview) {
    return {
      model: placed,
      refused:
        candidate && dirty ? [{ tabId: candidate.id, code: 'editor_tab_has_unsaved_draft' }] : []
    }
  }
  const closing = closeTabs(placed, {
    type: 'closeTabs',
    workspace: key,
    tabIds: [preview.id],
    refusePinned: true,
    dirtyTabIds: placement.dirtyTabIds
  })
  return closing.ok
    ? { model: closing.model, refused: closing.result.refused ?? [] }
    : { model: placed, refused: [] }
}
