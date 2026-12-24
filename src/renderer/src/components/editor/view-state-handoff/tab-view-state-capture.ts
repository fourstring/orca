import type { WorkspaceIdentity } from '../../../../../shared/window-ownership/window-claim-types'
import {
  TAB_VIEW_STATE_LIMITS,
  sanitizeTabViewStateSnapshots,
  type CombinedDiffTabViewAnchor,
  type TabViewStateMode,
  type TabViewStateSnapshotV1
} from '../../../../../shared/window-ownership/tab-view-state-handoff'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity
} from '../../../../../shared/worktree/host-qualified-identity'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { openFileIndex } from '@/store/slices/editor/tabs/workspace-editor-files'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { readCombinedDiffViewMemory } from '../combined-diff/remember-view/combined-diff-view-cache'
import {
  buildDiffViewStyleRefForFile,
  readDiffViewStyle,
  type DiffViewStyle
} from '../diff/view-preferences/diff-view-style'
import {
  diffViewStateCache,
  editorSelectionCache,
  editorViewStateCache,
  scrollTopCache
} from '../model-lifetime/retention/editor-view-state-cache'
import {
  diffViewAnchorMetaCache,
  extractDiffViewAnchorFromCachedState
} from './diff-view-state-hunk-anchor'
import { readLiveEditorView } from './live-editor-view-registry'
import { extractCodeViewAnchorFromViewState } from './monaco-anchor-codec'
import { buildTabViewModeRefForFile, readTabViewModeOverride } from './tab-view-mode-overrides'
import {
  buildTabViewContentKey,
  isNonTargetHandoffFile,
  resolveDiffStyleKindForHandoff,
  resolveEffectiveMarkdownModeForHandoff,
  resolveTabDisplayForFile,
  resolveTabViewCacheKeys,
  resolveTabViewKindForHandoff
} from './tab-view-state-content-key'
import { readUnconsumedHandoffSnapshotForCapture } from './tab-view-state-handoff-store'

export type ViewStateCaptureScope = {
  readonly keys?: ReadonlySet<string>
  readonly tabIds?: readonly string[]
  readonly groupIds?: readonly string[]
}

function findCachedMonacoViewState(viewStateKey: string) {
  const prefix = `${JSON.stringify(viewStateKey)},`
  let matched: ReturnType<typeof editorViewStateCache.get>
  for (const [key, value] of editorViewStateCache) {
    if (key.startsWith(`[${prefix}`)) {
      matched = value
    }
  }
  return matched
}

function captureExplicitDiffStyle(
  file: OpenFile,
  tab: Tab,
  display: WorkspaceIdentity,
  mode: TabViewStateMode | undefined
): DiffViewStyle | undefined {
  const styleKind = resolveDiffStyleKindForHandoff(file, mode)
  if (!styleKind) {
    return undefined
  }
  const ref = buildDiffViewStyleRefForFile(file, tab.id, { tab, display, kind: styleKind })
  return ref ? readDiffViewStyle(ref) : undefined
}

function captureCombinedDiffFromCache(diffViewStateKey: string): CombinedDiffTabViewAnchor | null {
  const memory = readCombinedDiffViewMemory(diffViewStateKey)
  if (!memory) {
    return null
  }
  const sections = memory.view?.sections
  let collapsed: CombinedDiffTabViewAnchor['collapsed']
  if (sections && sections.length > 0) {
    const collapsedCount = sections.filter((section) => section.collapsed).length
    const defaultCollapsed = collapsedCount > sections.length / 2
    const overrideKeys: string[] = []
    for (const section of sections) {
      if (overrideKeys.length >= TAB_VIEW_STATE_LIMITS.maxCollapsedOverrides) {
        break
      }
      if (section.collapsed !== defaultCollapsed) {
        overrideKeys.push(section.key)
      }
    }
    collapsed = { defaultCollapsed, overrideKeys }
  }
  const anchor = memory.scrollAnchor
  const sectionKey = anchor?.key ?? sections?.[0]?.key
  if (!sectionKey) {
    return null
  }
  return {
    kind: 'combined-diff',
    sectionKey,
    ...(anchor?.fallbackKeys?.length ? { fallbackKeys: anchor.fallbackKeys } : {}),
    sectionOffset: Math.max(0, anchor?.offset ?? 0),
    scrollTop: Math.max(0, anchor?.scrollTop ?? memory.scrollTop ?? 0),
    ...(collapsed ? { collapsed } : {})
  }
}

function captureSingleTabSnapshot(
  state: Pick<
    AppState,
    'openFiles' | 'unifiedTabsByWorktree' | 'editorViewMode' | 'markdownViewMode' | 'settings'
  >,
  tab: Tab,
  file: OpenFile,
  display: WorkspaceIdentity
): TabViewStateSnapshotV1 | null {
  const contentKey = buildTabViewContentKey(file)
  if (!contentKey) {
    return null
  }
  const modeRef = buildTabViewModeRefForFile(file, tab.id, display)
  const modeOverride = modeRef ? readTabViewModeOverride(modeRef) : undefined
  const effectiveEditorMode = modeOverride?.editorViewMode ?? state.editorViewMode[file.id]
  const effectiveMarkdownMode = resolveEffectiveMarkdownModeForHandoff(
    file,
    modeOverride?.markdownViewMode ?? state.markdownViewMode[file.id],
    state.settings?.markdownDefaultViewMode
  )

  // 1. Live mounted instance first (synchronous read; never waits for debounce or unmount).
  const live = readLiveEditorView(file.id, tab.id)
  if (live) {
    const diffStyle = captureExplicitDiffStyle(file, tab, display, live.mode)
    return {
      ref: { display, tabId: tab.id, entityId: file.id, kind: live.kind, contentKey },
      mode: live.mode,
      anchor: live.anchor,
      ...(live.contentVersion ? { contentVersion: live.contentVersion } : {}),
      ...(diffStyle ? { diffStyle } : {})
    }
  }

  // 2. Unmounted rapid A->B->A bounce: preserve unconsumed incoming handoff before local cache.
  const unconsumed = readUnconsumedHandoffSnapshotForCapture(display, tab.id, contentKey)
  if (unconsumed) {
    const currentStyle = captureExplicitDiffStyle(file, tab, display, unconsumed.mode)
    return currentStyle ? { ...unconsumed, diffStyle: currentStyle } : unconsumed
  }

  // 3. Unmounted local cache fallback (strictly per-tab, never copies bodies/drafts/global defaults).
  const resolved = resolveTabViewKindForHandoff(file, effectiveEditorMode, effectiveMarkdownMode)
  if (!resolved) {
    return null
  }
  const diffStyle = captureExplicitDiffStyle(file, tab, display, resolved.mode)
  const keys = resolveTabViewCacheKeys(file, tab.id)
  const ref = {
    display,
    tabId: tab.id,
    entityId: file.id,
    kind: resolved.kind,
    contentKey
  }

  if (resolved.kind === 'code') {
    const anchor = extractCodeViewAnchorFromViewState(
      findCachedMonacoViewState(keys.editorViewStateKey),
      scrollTopCache.get(keys.editorViewStateKey),
      editorSelectionCache.get(keys.editorViewStateKey)
    )
    return anchor ||
      diffStyle ||
      resolved.mode === 'markdown-source' ||
      effectiveEditorMode === 'edit'
      ? {
          ref,
          mode: resolved.mode,
          ...(anchor ? { anchor } : {}),
          ...(diffStyle ? { diffStyle } : {})
        }
      : null
  }
  if (resolved.kind === 'diff' || resolved.kind === 'changes') {
    const diff = extractDiffViewAnchorFromCachedState(
      diffViewStateCache.get(keys.diffViewStateKey),
      diffViewAnchorMetaCache.get(keys.diffViewStateKey)
    )
    return diff || diffStyle || resolved.mode === 'changes'
      ? {
          ref,
          mode: resolved.mode,
          ...(diff ? { anchor: diff } : {}),
          ...(diffStyle ? { diffStyle } : {})
        }
      : null
  }
  if (resolved.kind === 'combined-diff') {
    const combined = captureCombinedDiffFromCache(keys.diffViewStateKey)
    return combined || diffStyle
      ? {
          ref,
          mode: resolved.mode,
          ...(combined ? { anchor: combined } : {}),
          ...(diffStyle ? { diffStyle } : {})
        }
      : null
  }
  const scrollKey =
    resolved.kind === 'markdown-rich' ? keys.markdownRichScrollKey : keys.markdownPreviewScrollKey
  const scrollTop = scrollTopCache.get(scrollKey)
  const hasScroll = scrollTop !== undefined && Number.isFinite(scrollTop) && scrollTop > 0
  return {
    ref,
    mode: resolved.mode,
    ...(hasScroll ? { anchor: { kind: 'markdown', scrollTop } } : {}),
    ...(file.lastKnownDiskSignature ? { contentVersion: file.lastKnownDiskSignature } : {}),
    ...(diffStyle ? { diffStyle } : {})
  }
}

/** Synchronously captures bounded, optional view-state snapshots for departing tabs in `scope`. */
export function captureTabViewStateSnapshots(
  state: Pick<
    AppState,
    'openFiles' | 'unifiedTabsByWorktree' | 'editorViewMode' | 'markdownViewMode' | 'settings'
  >,
  scope: ViewStateCaptureScope,
  workspaces: readonly WorkspaceIdentity[]
): TabViewStateSnapshotV1[] {
  const filesById = openFileIndex(state.openFiles)
  const groupScoped = (scope.groupIds?.length ?? 0) > 0 || (scope.tabIds?.length ?? 0) > 0
  const allowedGroups = new Set(scope.groupIds ?? [])
  const allowedTabs = new Set(scope.tabIds ?? [])
  const collected: TabViewStateSnapshotV1[] = []
  const seen = new Set<string>()

  for (const ws of workspaces) {
    const wsKey = ws.includes('|') ? getWorktreeIdFromHostIdentity(ws) : ws
    const expectedHost = ws.includes('|')
      ? getExecutionHostIdFromWorktreeHostIdentity(ws)
      : undefined
    for (const tab of state.unifiedTabsByWorktree[wsKey] ?? []) {
      if (tab.contentType !== 'editor' && tab.contentType !== 'diff') {
        continue
      }
      if (groupScoped && !allowedGroups.has(tab.groupId) && !allowedTabs.has(tab.id)) {
        continue
      }
      const file = filesById.get(tab.entityId)
      if (!file || isNonTargetHandoffFile(file)) {
        continue
      }
      const display = resolveTabDisplayForFile(state, file, tab.id, tab)
      if (expectedHost !== undefined && display !== ws) {
        continue
      }
      const dedupeKey = `${display}\0${tab.id}`
      if (seen.has(dedupeKey)) {
        continue
      }
      seen.add(dedupeKey)
      try {
        const snapshot = captureSingleTabSnapshot(state, tab, file, display)
        if (snapshot) {
          collected.push(snapshot)
        }
      } catch {
        // Per-tab capture isolation: a single broken view never breaks release or WP3D handoff.
      }
    }
  }
  return sanitizeTabViewStateSnapshots(collected)
}
