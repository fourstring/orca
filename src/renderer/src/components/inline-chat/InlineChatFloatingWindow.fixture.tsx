import * as React from 'react'
import { useCallback, useMemo, useState } from 'react'
import { ChevronDown, GitCommitHorizontal, Plus, SendHorizontal, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/class-names'
import { defineFixture } from '../../component-fixtures/component-fixture'
import { FixtureCodeBackdrop } from '../../component-fixtures/FixtureCodeBackdrop'
import {
  DEFAULT_INLINE_CHAT_FLOATING_HEIGHT,
  DEFAULT_INLINE_CHAT_FLOATING_WIDTH,
  MIN_INLINE_CHAT_FLOATING_HEIGHT,
  MIN_INLINE_CHAT_FLOATING_WIDTH,
  clampInlineChatFloatingGeometry,
  type InlineChatFloatingGeometry,
  type InlineChatFloatingViewport
} from '@/store/slices/inline-chat/store-keys'
import type {
  InlineChatAnchorRect,
  InlineChatFloatingDraftWindowState
} from '@/store/slices/inline-chat/store-types'
import { NATIVE_CHAT_APPEARANCE_ROOT_CLASS } from '@/components/native-chat/appearance/native-chat-appearance-style'
import { useNativeChatStoreAppearanceStyle } from '@/components/native-chat/appearance/use-native-chat-store-appearance-style'
import { useAppStore } from '@/store'
import { InlineChatComposer } from './InlineChatComposer'
import { InlineChatFloatingWindow } from './InlineChatFloatingWindow'
import {
  InlineChatSelectionPreview,
  resolveInlineChatSelectionPreviewModel
} from './InlineChatSelectionPreview'
import { InlineChatWindowHeader } from './InlineChatWindowHeader'

const noop = (): void => {}

const DEFAULT_GEOMETRY: InlineChatFloatingGeometry = {
  width: DEFAULT_INLINE_CHAT_FLOATING_WIDTH,
  height: DEFAULT_INLINE_CHAT_FLOATING_HEIGHT,
  x: null,
  y: null
}

const DEFAULT_ANCHOR_RECT: InlineChatAnchorRect = {
  left: 44,
  top: 72,
  width: 340,
  height: 44
}

const COMPACT_GEOMETRY: InlineChatFloatingGeometry = {
  width: MIN_INLINE_CHAT_FLOATING_WIDTH,
  height: MIN_INLINE_CHAT_FLOATING_HEIGHT,
  x: 340,
  y: 72
}

function FixtureWindowHeader({
  title,
  commitSha
}: {
  title: string
  commitSha: string
}): React.JSX.Element {
  return (
    <div
      data-inline-chat-drag-handle="true"
      className="flex h-10 cursor-grab items-center justify-between gap-2 border-b border-border bg-card px-2.5 active:cursor-grabbing"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Button type="button" variant="ghost" size="xs" className="min-w-0 max-w-[180px]">
          <span className="truncate font-medium">{title}</span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </Button>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 font-mono text-2xs text-muted-foreground">
          <GitCommitHorizontal className="size-3 shrink-0" aria-hidden />
          {commitSha}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button type="button" variant="ghost" size="icon-xs" aria-label="New thread">
          <Plus className="size-3.5" aria-hidden />
        </Button>
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Close">
          <X className="size-3.5" aria-hidden />
        </Button>
      </div>
    </div>
  )
}

const THREAD_FIXTURE_PREVIEW = {
  key: 'fixture-thread-anchor',
  filePath: 'src/renderer/src/components/tab-bar/SortableTab.tsx',
  code: 'export function SortableTab({ tab }: Props) {\n  if (!tab.visible) {\n    return null\n  }\n  return <TabItem tab={tab} />\n}',
  language: 'tsx',
  rangeLabel: 'L14–19'
}

function FixtureConversationBody({ compact = false }: { compact?: boolean }): React.JSX.Element {
  const appearance = useNativeChatStoreAppearanceStyle()
  return (
    <div
      data-native-chat-root="true"
      data-native-chat-scheme={appearance.colorScheme}
      style={appearance}
      className={`${NATIVE_CHAT_APPEARANCE_ROOT_CLASS} flex min-h-0 flex-1 flex-col bg-card [container-type:size]`}
    >
      <InlineChatSelectionPreview model={THREAD_FIXTURE_PREVIEW} variant="thread" />
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto scrollbar-sleek p-3 text-sm">
        <div className="ml-auto max-w-[85%] rounded-lg border border-border bg-muted px-3 py-2 text-xs text-foreground">
          Why does <code className="font-mono">SortableTab</code> bail out before rendering when{' '}
          <code className="font-mono">tab.visible</code> is false?
        </div>
        <div className="space-y-1.5 text-xs leading-relaxed text-foreground">
          <p>
            Returning <code className="rounded bg-muted px-1 py-0.5 font-mono">null</code> skips DOM
            layout for hidden tabs while keeping store subscriptions stable in the parent tab strip.
          </p>
          {!compact ? (
            <p className="text-muted-foreground">
              The floating window stays non-modal so you can continue selecting code or scrolling
              the editor behind it.
            </p>
          ) : null}
        </div>
      </div>
      <div className="shrink-0 border-t border-border p-2.5">
        <div className="flex items-center justify-between gap-2 rounded-md border border-input bg-background px-2.5 py-1.5">
          <span className="truncate text-xs text-muted-foreground">Ask a follow-up question…</span>
          <Button type="button" variant="secondary" size="icon-xs" aria-label="Send">
            <SendHorizontal className="size-3.5" aria-hidden />
          </Button>
        </div>
      </div>
    </div>
  )
}

function InlineChatFloatingWindowHarness({
  initialGeometry,
  anchorRect,
  title,
  commitSha,
  compact = false
}: {
  initialGeometry: InlineChatFloatingGeometry
  anchorRect: InlineChatAnchorRect | null
  title: string
  commitSha: string
  compact?: boolean
}): React.JSX.Element {
  const [geometry, setGeometry] = useState<InlineChatFloatingGeometry>(initialGeometry)
  const handleGeometryChange = useCallback(
    (patch: Partial<InlineChatFloatingGeometry>, viewport?: InlineChatFloatingViewport): void => {
      setGeometry((previous) =>
        clampInlineChatFloatingGeometry(
          {
            width: patch.width ?? previous.width,
            height: patch.height ?? previous.height,
            x: patch.x !== undefined ? patch.x : previous.x,
            y: patch.y !== undefined ? patch.y : previous.y
          },
          viewport
        )
      )
    },
    []
  )

  const headerNode = useMemo(
    () => <FixtureWindowHeader title={title} commitSha={commitSha} />,
    [commitSha, title]
  )

  return (
    <div
      className={cn(
        'relative w-full overflow-hidden rounded-lg border border-border bg-editor-surface',
        compact ? 'h-[400px]' : 'h-[560px]'
      )}
    >
      <div className="flex h-8 items-center border-b border-border bg-card px-3 font-mono text-2xs text-muted-foreground">
        src/renderer/src/components/tab-bar/SortableTab.tsx
      </div>
      <div className="relative">
        <div className="pointer-events-none absolute top-[48px] right-4 left-3 h-[42px] rounded-xs bg-inline-chat-highlight" />
        <FixtureCodeBackdrop rows={3} />
      </div>
      <InlineChatFloatingWindow
        open
        geometry={geometry}
        anchorRect={anchorRect}
        sessionBoundaryKey={compact ? 'session-compact' : 'session-default'}
        header={headerNode}
        onGeometryChange={handleGeometryChange}
        onClose={noop}
      >
        <FixtureConversationBody compact={compact} />
      </InlineChatFloatingWindow>
    </div>
  )
}

function renderDefaultPositioned(): React.JSX.Element {
  return (
    <InlineChatFloatingWindowHarness
      initialGeometry={DEFAULT_GEOMETRY}
      anchorRect={DEFAULT_ANCHOR_RECT}
      title="Explain SortableTab visibility"
      commitSha="a1b2c3d"
    />
  )
}

function renderCompactMinSize(): React.JSX.Element {
  return (
    <InlineChatFloatingWindowHarness
      initialGeometry={COMPACT_GEOMETRY}
      anchorRect={null}
      title="Compact anchor thread"
      commitSha="f4e5d6c"
      compact
    />
  )
}

export const defaultPositioned = defineFixture({
  width: 880,
  render: renderDefaultPositioned
})

export const compactMinSize = defineFixture({
  width: 720,
  render: renderCompactMinSize
})

const DRAFT_FIXTURE_WINDOW: InlineChatFloatingDraftWindowState = {
  mode: 'draft',
  draftId: 'fixture-draft-1',
  composerId: 'fixture-composer-1',
  hostId: 'local',
  worktree: 'id:ws-fixture',
  worktreeId: 'ws-fixture',
  fileId: null,
  filePath: 'src/renderer/src/components/tab-bar/SortableTab.tsx',
  viewTarget: { kind: 'working-tree', headSha: null },
  resolutionKey: null,
  surfaceKind: 'monaco-file',
  anchorRect: null,
  existingAnchorId: null,
  range: { startLine: 14, startCol: 1, endLine: 18, endCol: 28 },
  selectedRawText: 'if (!tab.visible) {\n  return null\n}',
  selectedVisibleText: null,
  visibleTextOccurrence: null,
  mdBlockStartLine: null,
  mdBlockEndLine: null,
  languageId: 'typescript',
  isDiffOriginalSide: false,
  composer: {
    text: '',
    paths: [],
    agent: 'claude',
    permission: 'ask',
    model: 'claude-sonnet-4-6',
    options: { effort: 'high' }
  }
}

const DETECTED_FIXTURE_AGENTS: ('claude' | 'codex')[] = ['claude', 'codex']

const DRAFT_FIXTURE_STORE = {
  detectedAgentIds: DETECTED_FIXTURE_AGENTS,
  inlineChatFloatingWindow: DRAFT_FIXTURE_WINDOW
}

function DraftQuickChatComposerStage({ tall = false }: { tall?: boolean }): React.JSX.Element {
  const appearance = useNativeChatStoreAppearanceStyle()
  const win =
    useAppStore((s) =>
      s.inlineChatFloatingWindow?.mode === 'draft' ? s.inlineChatFloatingWindow : null
    ) ?? DRAFT_FIXTURE_WINDOW
  const agent = win.composer?.agent ?? 'claude'
  const selectionPreview = resolveInlineChatSelectionPreviewModel({
    win,
    anchor: null,
    needsSelection: false
  })
  return (
    <div
      className={cn(
        'relative w-full overflow-hidden rounded-lg border border-border bg-editor-surface',
        tall ? 'h-[620px]' : 'h-[340px]'
      )}
    >
      <FixtureCodeBackdrop rows={tall ? 6 : 3} />
      <InlineChatFloatingWindow
        open
        geometry={{ width: MIN_INLINE_CHAT_FLOATING_WIDTH, height: 260, x: 24, y: 24 }}
        anchorRect={null}
        sessionBoundaryKey="draft:fixture-draft-1"
        header={
          <InlineChatWindowHeader
            mode="draft"
            anchors={[]}
            activeAnchor={null}
            activeThread={null}
            draftRangeLabel="L14–18"
            draftSupportsPermissionMode
            onSelectThread={noop}
            onClose={noop}
          />
        }
        onGeometryChange={noop}
        onClose={noop}
      >
        <div
          data-native-chat-root="true"
          data-native-chat-scheme={appearance.colorScheme}
          style={appearance}
          className={`${NATIVE_CHAT_APPEARANCE_ROOT_CLASS} flex min-h-0 flex-1 flex-col justify-between bg-card [container-type:size]`}
        >
          <div className="flex min-h-0 flex-1 flex-col p-2.5">
            {selectionPreview ? (
              <InlineChatSelectionPreview model={selectionPreview} variant="draft" />
            ) : null}
          </div>
          <InlineChatComposer win={win} agent={agent} target={{ kind: 'local' }} />
        </div>
      </InlineChatFloatingWindow>
    </div>
  )
}

export const draftComposerCompact = defineFixture({
  width: 440,
  store: DRAFT_FIXTURE_STORE,
  render: () => <DraftQuickChatComposerStage />
})

export const draftComposerPickerOpen = defineFixture({
  width: 520,
  store: DRAFT_FIXTURE_STORE,
  render: () => <DraftQuickChatComposerStage tall />,
  interact: async () => {
    const trigger = document.querySelector<HTMLElement>('[data-agent-launch-picker-trigger="true"]')
    trigger?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
})
