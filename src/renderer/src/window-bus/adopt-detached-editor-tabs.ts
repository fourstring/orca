import {
  SESSION_RELEVANT_FIELDS,
  shouldPersistWorkspaceSession
} from '@/lib/workspace/persistence/workspace-session'
import { windowAcknowledgedSessionEntries } from '@/lib/workspace/persistence/workspace-session-acknowledged-entries'
import { patchWorkspaceSessionByHost } from '@/lib/workspace/persistence/workspace-session-host-persistence'
import { buildWorkspaceSessionPatch } from '@/lib/workspace/persistence/workspace-session-patch'
import { afterPendingEntityTabs } from '@/runtime/workspace-layout/intents/layout-owner-pending-tabs'
import { useAppStore } from '@/store/index'
import { buildOwnedEditorFileId } from '@/store/slices/editor/file-ids/editor-file-ids'
import type { EditorTabSelection } from '@/store/slices/editor/types/open-file'
import {
  isAuxiliaryEditorDeckRecordEmpty,
  withoutTeammateAuxiliaryDeck
} from '../../../shared/multi-window/auxiliary-editor-deck-persistence'
import {
  auxiliaryEditorDeckRecordSchema,
  type AuxiliaryEditorDeckRecord
} from '../../../shared/multi-window/auxiliary-editor-deck-types'
import {
  isWindowSlotKey,
  type DetachedSurfaceKind
} from '../../../shared/multi-window/window-descriptor-types'
import {
  STATIC_RIGHT_SIDEBAR_TABS,
  type ActiveRightSidebarTab,
  type RightSidebarExplorerView
} from '../../../shared/ui-chrome/ui-chrome-types'
import type { PersistedOpenFile } from '../../../shared/workspace-session/workspace-session-state-types'
import { isKnownPrimaryWorkspace } from './right-sidebar-delegation-payload-parsers'
import { createPrimaryDetachedSurfaceRedockSync } from './stranded-auxiliary-deck-recovery'
import { callWindowRpc, isWindowBusError, type WindowBusRpcHandlerMap } from './window-bus-client'

export const PRIMARY_WORKBENCH_ADOPT_NAMESPACE = 'workbench'

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const ACTIVE_STATIC_TABS: ReadonlySet<string> = new Set(
  STATIC_RIGHT_SIDEBAR_TABS.filter((tab) => tab !== 'search')
)

const isActiveRightSidebarTab = (v: unknown): v is ActiveRightSidebarTab =>
  typeof v === 'string' &&
  (ACTIVE_STATIC_TABS.has(v) || (v.startsWith('plugin:') && v.length > 'plugin:'.length))

const isRightSidebarExplorerView = (v: unknown): v is RightSidebarExplorerView =>
  v === 'files' || v === 'search'

export type AdoptionMode = 'redock' | 'stranded-recovery'

function awaitEntityTabsSettled(worktreeId: string, fileId: string): Promise<void> {
  return new Promise((resolve) => afterPendingEntityTabs(worktreeId, fileId, resolve))
}

function appendStrandedDrafts(worktreeId: string, drafts: readonly PersistedOpenFile[]): void {
  if (drafts.length === 0) {
    return
  }
  useAppStore.setState((s) => {
    const byPath = new Map((s.strandedEditorDrafts[worktreeId] ?? []).map((f) => [f.filePath, f]))
    for (const draft of drafts) {
      if (!byPath.has(draft.filePath)) {
        byPath.set(draft.filePath, draft)
      }
    }
    return {
      strandedEditorDrafts: { ...s.strandedEditorDrafts, [worktreeId]: [...byPath.values()] }
    }
  })
}

export const matchesDeckActiveFile = (
  pf: PersistedOpenFile,
  worktreeId: string,
  activeKey: string | null
): boolean =>
  Boolean(
    activeKey &&
    (activeKey === pf.filePath ||
      activeKey.endsWith(`::${pf.filePath}`) ||
      activeKey === buildOwnedEditorFileId(pf.filePath, worktreeId, pf.runtimeEnvironmentId))
  )

export async function adoptAuxiliaryDeckIntoPrimaryStore(
  deck: AuxiliaryEditorDeckRecord,
  mode: AdoptionMode
): Promise<void> {
  for (const [workspaceKey, files] of Object.entries(deck.deckOpenFilesByWorkspace)) {
    if (files.length === 0) {
      continue
    }
    const targetWorktreeId = files[0]?.worktreeId || workspaceKey
    if (!isKnownPrimaryWorkspace(useAppStore.getState(), targetWorktreeId)) {
      appendStrandedDrafts(
        targetWorktreeId,
        files.filter((pf) => pf.readOnly !== true && pf.dirtyDraftContent !== undefined)
      )
      continue
    }
    const activeKey =
      deck.deckActiveFileByWorkspace[targetWorktreeId] ??
      deck.deckActiveFileByWorkspace[workspaceKey] ??
      null
    const matchesActive = (pf: PersistedOpenFile): boolean =>
      matchesDeckActiveFile(pf, pf.worktreeId || targetWorktreeId, activeKey)
    const activeMatches = files.filter(matchesActive)
    const ordered =
      activeMatches.length > 0
        ? [...files.filter((pf) => !matchesActive(pf)), ...activeMatches]
        : files
    for (let index = 0; index < ordered.length; index += 1) {
      const pf = ordered[index]
      const { dirtyDraftContent, isPreview, ...persistedBase } = pf
      const worktreeId = pf.worktreeId || targetWorktreeId
      const beforeState = useAppStore.getState()
      const shouldSelect =
        activeMatches.length > 0 ? matchesActive(pf) : index === ordered.length - 1
      const selection: EditorTabSelection =
        shouldSelect && beforeState.activeWorktreeId === worktreeId ? 'focus' : 'background'
      const hadExistingDirty = beforeState.openFiles.some(
        (existing) =>
          existing.worktreeId === worktreeId &&
          existing.filePath === pf.filePath &&
          existing.isDirty &&
          beforeState.editorDrafts[existing.id] !== undefined
      )
      const isReadOnly = pf.readOnly === true
      const hasDirtyDraft = !isReadOnly && dirtyDraftContent !== undefined
      const fileId = beforeState.openFile(
        {
          ...persistedBase,
          worktreeId,
          mode: 'edit',
          ...(isReadOnly ? { lastKnownDiskSignature: undefined } : {})
        },
        { preview: isPreview === true && !hasDirtyDraft, selection }
      )
      await awaitEntityTabsSettled(worktreeId, fileId)
      if (
        hasDirtyDraft &&
        dirtyDraftContent !== undefined &&
        (mode === 'redock' || !hadExistingDirty)
      ) {
        const store = useAppStore.getState()
        if (pf.lastKnownDiskSignature) {
          store.setLastKnownDiskSignature(fileId, pf.lastKnownDiskSignature)
        }
        store.setEditorDraft(fileId, dirtyDraftContent)
        store.markFileDirty(fileId, true)
      }
    }
  }
}

export async function flushDurablePrimarySessionCheckpoint(): Promise<boolean> {
  const sessionApi = typeof window !== 'undefined' ? window.api?.session : undefined
  const freshState = useAppStore.getState()
  if (!sessionApi || !shouldPersistWorkspaceSession(freshState)) {
    return false
  }
  const patch = buildWorkspaceSessionPatch(freshState, SESSION_RELEVANT_FIELDS)
  if (Object.keys(patch).length > 0) {
    await patchWorkspaceSessionByHost(
      sessionApi,
      patch,
      freshState,
      windowAcknowledgedSessionEntries,
      SESSION_RELEVANT_FIELDS
    ).written
  }
  if (typeof sessionApi.flush === 'function') {
    await sessionApi.flush()
  }
  return true
}

function applyRedockedRightSidebarState(
  surfaceKind: DetachedSurfaceKind,
  rawTab: unknown,
  rawExplorerView: unknown
): void {
  if (surfaceKind !== 'right-sidebar') {
    return
  }
  const store = useAppStore.getState()
  store.markRightSidebarDocked({ open: true })
  if (isActiveRightSidebarTab(rawTab)) {
    store.setRightSidebarTab(rawTab)
  }
  if (rawTab === 'explorer' && isRightSidebarExplorerView(rawExplorerView)) {
    store.setRightSidebarExplorerView(rawExplorerView)
  }
}

export async function handleAdoptDetachedEditorTabs(
  raw: unknown
): Promise<{ readonly durable: boolean }> {
  if (!isRecord(raw) || !isWindowSlotKey(raw.slotKey) || raw.slotKey === 'primary') {
    return { durable: false }
  }
  if (!shouldPersistWorkspaceSession(useAppStore.getState())) {
    return { durable: false }
  }
  if (typeof window !== 'undefined' && window.api?.windows?.canDetachWindows === true) {
    const admission = await callWindowRpc<{ allowed?: boolean }>(
      { kind: 'main' },
      'auxiliaryClose',
      'canAcceptRedockAdoption',
      [{ slotKey: raw.slotKey }]
    ).catch((err) =>
      isWindowBusError(err) && err.code === 'HANDLER_ERROR' ? { allowed: true } : { allowed: false }
    )
    if (admission?.allowed !== true) {
      return { durable: false }
    }
  }
  const surfaceKind: DetachedSurfaceKind =
    raw.surfaceKind === 'tab-group' ? 'tab-group' : 'right-sidebar'
  const rawDeck = raw.deck
  let sanitizedDeck: AuxiliaryEditorDeckRecord | null = null
  if (rawDeck !== null && rawDeck !== undefined) {
    if (!isRecord(rawDeck)) {
      return { durable: false }
    }
    if (Object.keys(rawDeck).length > 0) {
      const parsed = auxiliaryEditorDeckRecordSchema.safeParse(rawDeck)
      if (!parsed.success) {
        return { durable: false }
      }
      const candidate = withoutTeammateAuxiliaryDeck(parsed.data)
      sanitizedDeck = isAuxiliaryEditorDeckRecordEmpty(candidate) ? null : candidate
    }
  }
  try {
    if (sanitizedDeck) {
      await adoptAuxiliaryDeckIntoPrimaryStore(sanitizedDeck, 'redock')
    }
    applyRedockedRightSidebarState(surfaceKind, raw.rightSidebarTab, raw.rightSidebarExplorerView)
    const durable = await flushDurablePrimarySessionCheckpoint()
    return { durable }
  } catch {
    return { durable: false }
  }
}

export const PRIMARY_WORKBENCH_ADOPT_HANDLERS: WindowBusRpcHandlerMap = {
  adoptDetachedEditorTabs: (raw: unknown) => handleAdoptDetachedEditorTabs(raw)
}

export const startPrimaryDetachedSurfaceRedockSync = (): (() => void) =>
  createPrimaryDetachedSurfaceRedockSync({
    adoptStrandedDeck: (deck) => adoptAuxiliaryDeckIntoPrimaryStore(deck, 'stranded-recovery'),
    flushDurableCheckpoint: flushDurablePrimarySessionCheckpoint
  })
