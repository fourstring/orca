import { EditorPanelHeader } from '@/components/editor/panel/header/EditorPanelHeader'
import { useTranslate } from '@/i18n/use-translate'
import { defineFixture } from '../../component-fixtures/component-fixture'
import {
  FIXTURE_ANCHORED_COMMIT,
  FIXTURE_ANCHORED_ITEMS,
  FIXTURE_COMMIT_MISSING_ITEMS,
  FIXTURE_CURRENT_PATH,
  FIXTURE_ORIGINAL_ONLY_ITEMS,
  FIXTURE_SINGLE_ANCHORED_MODIFIED,
  FIXTURE_UNANCHORED_ITEMS,
  FIXTURE_UNTITLED_WAITING_ITEMS,
  NARROW_HEADER_FILE,
  NARROW_HEADER_FIXTURE_STORE
} from './inline-chat-drawer-data.test-fixture'
import { formatInlineChatDrawerDeleteRefusal } from './inline-chat-drawer-reanchor-guard'
import { InlineChatFileDrawer, type InlineChatDrawerAnchorItem } from './InlineChatFileDrawer'

const noop = (): void => {}
const noopToggle = (_checked: boolean): void => {}
const noopOpen = (_item: InlineChatDrawerAnchorItem): void => {}
const noopReanchor = (_item: InlineChatDrawerAnchorItem): void => {}
const noopDelete = (_item: InlineChatDrawerAnchorItem): void => {}

function DrawerStage({
  compact = false,
  children
}: {
  compact?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div
      className={compact ? 'min-h-[240px] bg-editor-surface' : 'min-h-[580px] bg-editor-surface'}
    >
      <div className="flex h-8 items-center justify-between border-b border-border bg-background px-3">
        <span className="truncate font-mono text-xs text-muted-foreground">
          {FIXTURE_CURRENT_PATH}
        </span>
        {children}
      </div>
    </div>
  )
}

export const anchoredAndUnanchored = defineFixture({
  width: 460,
  render: () => (
    <DrawerStage>
      <InlineChatFileDrawer
        open
        anchored={FIXTURE_ANCHORED_ITEMS}
        unanchored={FIXTURE_UNANCHORED_ITEMS}
        currentFilePath={FIXTURE_CURRENT_PATH}
        status="ready"
        includeOtherBranches={false}
        hasHiddenNonAncestorUnanchored
        canReanchor
        hasLiveSelection
        activeAnchorId={FIXTURE_ANCHORED_COMMIT.anchorId}
        onToggleIncludeOtherBranches={noopToggle}
        onOpenAnchor={noopOpen}
        onReanchorAnchor={noopReanchor}
        onDeleteAnchor={noopDelete}
      />
    </DrawerStage>
  )
})

export const unifiedDiffOriginalGroup = defineFixture({
  width: 460,
  render: () => (
    <DrawerStage>
      <InlineChatFileDrawer
        open
        anchored={FIXTURE_SINGLE_ANCHORED_MODIFIED}
        originalOnlyAnchored={FIXTURE_ORIGINAL_ONLY_ITEMS}
        unanchored={FIXTURE_UNANCHORED_ITEMS}
        currentFilePath={FIXTURE_CURRENT_PATH}
        status="ready"
        includeOtherBranches
        isUnifiedDiff
        canReanchor
        hasLiveSelection={false}
        onToggleIncludeOtherBranches={noopToggle}
        onOpenAnchor={noopOpen}
        onReanchorAnchor={noopReanchor}
        onDeleteAnchor={noopDelete}
        onSwitchToSideBySide={noop}
      />
    </DrawerStage>
  )
})

/** Automatic inline collapse with side-by-side preference already enabled: guides widening without a contradicting switch button, and verifies untitled waiting thread fallback. */
export const autoCollapsedInlineDiff = defineFixture({
  width: 460,
  render: () => (
    <DrawerStage>
      <InlineChatFileDrawer
        open
        anchored={FIXTURE_UNTITLED_WAITING_ITEMS}
        originalOnlyAnchored={FIXTURE_ORIGINAL_ONLY_ITEMS}
        unanchored={FIXTURE_UNANCHORED_ITEMS}
        currentFilePath={FIXTURE_CURRENT_PATH}
        status="ready"
        includeOtherBranches={false}
        isUnifiedDiff
        isAutoInlineDiff
        canReanchor
        hasLiveSelection={false}
        onToggleIncludeOtherBranches={noopToggle}
        onOpenAnchor={noopOpen}
        onReanchorAnchor={noopReanchor}
        onDeleteAnchor={noopDelete}
      />
    </DrawerStage>
  )
})

/** Truncated large diff: history-only (Delete and Re-anchor removed). */
export const largeDiffHistoryOnly = defineFixture({
  width: 460,
  render: () => (
    <DrawerStage>
      <InlineChatFileDrawer
        open
        anchored={[]}
        unanchored={FIXTURE_COMMIT_MISSING_ITEMS}
        currentFilePath={FIXTURE_CURRENT_PATH}
        status="ready"
        includeOtherBranches
        isLargeDiffLimited
        canReanchor={false}
        renameLookupTimedOut
        renameLimitExceeded
        onToggleIncludeOtherBranches={noopToggle}
        onOpenAnchor={noopOpen}
      />
    </DrawerStage>
  )
})

function DeleteRefusalFixture(): React.JSX.Element {
  const t = useTranslate()
  return (
    <DrawerStage>
      <InlineChatFileDrawer
        open
        anchored={FIXTURE_ANCHORED_ITEMS}
        unanchored={FIXTURE_UNANCHORED_ITEMS}
        currentFilePath={FIXTURE_CURRENT_PATH}
        status="ready"
        includeOtherBranches={false}
        canReanchor
        hasLiveSelection
        actionError={formatInlineChatDrawerDeleteRefusal(t)}
        onDismissActionError={noop}
        onToggleIncludeOtherBranches={noopToggle}
        onOpenAnchor={noopOpen}
        onReanchorAnchor={noopReanchor}
        onDeleteAnchor={noopDelete}
      />
    </DrawerStage>
  )
}

/** Neutral localized deletion refusal alert on an eligible drawer. */
export const deleteRefusal = defineFixture({
  width: 460,
  render: () => <DeleteRefusalFixture />
})

export const loadingState = defineFixture({
  width: 460,
  render: () => (
    <DrawerStage compact>
      <InlineChatFileDrawer
        open
        anchored={[]}
        unanchored={[]}
        currentFilePath={FIXTURE_CURRENT_PATH}
        status="loading"
        includeOtherBranches={false}
        onToggleIncludeOtherBranches={noopToggle}
        onOpenAnchor={noopOpen}
      />
    </DrawerStage>
  )
})

export const errorState = defineFixture({
  width: 460,
  render: () => (
    <DrawerStage compact>
      <InlineChatFileDrawer
        open
        anchored={[]}
        unanchored={[]}
        currentFilePath={FIXTURE_CURRENT_PATH}
        status="error"
        loadError="Unable to resolve inline chats: host daemon timed out."
        includeOtherBranches={false}
        onToggleIncludeOtherBranches={noopToggle}
        onRetry={noop}
        onOpenAnchor={noopOpen}
      />
    </DrawerStage>
  )
})

/** Real narrow EditorPanelHeader (440px) with the live inline-chat trigger, count badge, and pending dot visible. */
export const narrowHeaderWithDrawer = defineFixture({
  width: 440,
  store: NARROW_HEADER_FIXTURE_STORE,
  render: () => (
    <div className="bg-editor-surface">
      <EditorPanelHeader
        activeFile={NARROW_HEADER_FILE}
        viewStateId={NARROW_HEADER_FILE.id}
        copiedPathVisible={false}
        isSingleDiff={false}
        isDiffSurface={false}
        isMarkdown
        isCsv={false}
        isNotebook={false}
        hasEditorToggle
        availableEditorToggleModes={['source', 'rich', 'changes']}
        effectiveToggleValue="rich"
        canOpenPreview={false}
        canShowMarkdownPreview
        canShowMarkdownTableOfContents
        isMarkdownTableOfContentsDisabled={false}
        shouldShowMarkdownExportAction
        canExportMarkdownToPdf
        showMarkdownTableOfContents={false}
        canShowMarkdownFrontmatterToggle={false}
        markdownFrontmatterVisible={false}
        sideBySide={false}
        openFileState={{ canOpen: true }}
        onCopyPath={noop}
        onOpenDiffTargetFile={noop}
        onOpenPreview={noop}
        onOpenMarkdownPreview={noop}
        onToggleSideBySide={noop}
        onEditorToggleChange={noop}
        onToggleMarkdownTableOfContents={noop}
        onToggleMarkdownFrontmatter={noop}
        onExportMarkdownToPdf={noop}
        onReloadFromDisk={noop}
        inlineChatContext={{
          isVisible: true,
          mdViewMode: 'rich',
          markdownRenderMode: 'rich-editor'
        }}
      />
    </div>
  )
})
