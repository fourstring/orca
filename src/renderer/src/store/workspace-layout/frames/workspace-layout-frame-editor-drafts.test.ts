// Proves layout-frame draft hydration invariants across window ownership moves (REVIEW-55988 H1-H4).

import { describe, expect, it } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { getDefaultWorkspaceSession } from '../../../../../shared/orca-profiles/constants'
import { loadWorkspaceLayoutWithoutReport } from '../../../../../shared/workspace-layout/persistence/workspace-layout-load'
import { nameBasedLoadContext } from '../../../../../shared/workspace-layout/persistence/workspace-layout-minted-ids'
import {
  publishWorkspaceLayout,
  type PublishedWorkspaceLayout
} from '../../../../../shared/workspace-layout/published-layout/workspace-layout-published'
import {
  applyWorkspaceLayoutRecordChange,
  diffPublishedLayouts,
  indexPublishedLayout
} from '../../../../../shared/workspace-layout/published-layout/workspace-layout-records'
import type {
  PersistedOpenFile,
  WorkspaceSessionState
} from '../../../../../shared/workspace-session/workspace-session-state-types'
import { assertEditorBufferInvariant } from '../../slices/editor/buffers/editor-buffer-record-lifecycle'
import { NO_HELD_TABS } from './workspace-layout-frame-held-tabs'
import {
  fullLayoutFrameBuildPatch,
  workspaceLayoutFrameBuildPatch,
  type LayoutFrameBuildHolds
} from '@/runtime/workspace-layout/frames/workspace-layout-frame-builds'
import { createTestStore } from '../../testing/app-store-test-fixture'
import {
  canReplaceEditorPreview,
  protectPreview
} from '../../slices/editor/tabs/editor-preview-protection'
import {
  preparePreview,
  scheduleEditorProposal
} from '../../slices/editor/tabs/editor-preview-proposal'
import {
  afterPendingTab,
  beginPendingTab,
  isEntityOpenPending
} from '@/runtime/workspace-layout/intents/layout-owner-pending-tabs'
import {
  registerEditorFrameFlush,
  registerPendingEditorFlush
} from '@/components/editor/save/flush/editor-pending-flush'
import { isAutosaveSuspendedForFile } from '@/components/editor/autosave/editor-autosave'
import { liveEditorSaveWriter } from '@/components/editor/save/queue/editor-save-writer-view'
import {
  beginEditorDeparture,
  cancelEditorDeparture,
  recordEditorDeparture
} from '@/runtime/window-ownership/editor-release-scope'
import { editorTransferHeld } from '@/runtime/window-ownership/editor-transfer-hold'
import { provideLayoutFrameWorkspaces } from '@/runtime/workspace-layout/frames/layout-frame-workspaces'
import { reconcileEditorFrame } from '@/runtime/workspace-layout/frames/editor-frame-recovery'
import {
  isolatedDrafts,
  discardIsolatedDraft
} from '@/runtime/workspace-layout/frames/editor-draft-quarantine'
import { makeWorktree } from '../../slices/worktrees/worktree.test-fixture'
import {
  editorIntentsUnsettled,
  trackEditorOpen,
  waitForEditorIntents
} from '../../slices/editor/tabs/editor-preview-protection'
import type { WindowLayoutCommand } from '@/runtime/workspace-layout/commands/layout-apply-send'
import { editorPlacementIntent } from '../../slices/editor/tabs/editor-placement-intent'
import {
  EditorFrameEvidence,
  flushRemovedEditorBuffers
} from '@/runtime/workspace-layout/frames/editor-frame-evidence'
import type { WorkspaceLayoutCache } from '../workspace-layout-cache'

const WS_KEY = 'repo-a::/ws/alpha'
const FILE_A = '/ws/alpha/server.ts'
const FILE_B = '/ws/alpha/config.ts'

const NO_HOLDS: LayoutFrameBuildHolds = {
  keepsTerminalLayout: () => false,
  newRowFields: () => null,
  held: NO_HELD_TABS,
  hidesHosted: 'desktopOnly'
}

type PersistedDraftSpec = {
  readonly filePath: string
  readonly relativePath: string
  readonly dirtyDraftContent?: string
  readonly lastKnownDiskSignature?: string
  readonly readOnly?: boolean
}

function buildMainSession(files: readonly PersistedDraftSpec[]): WorkspaceSessionState {
  const openFiles: PersistedOpenFile[] = files.map((file) => ({
    filePath: file.filePath,
    relativePath: file.relativePath,
    worktreeId: WS_KEY,
    language: 'typescript',
    ...(file.readOnly ? { readOnly: true } : {}),
    ...(file.dirtyDraftContent !== undefined ? { dirtyDraftContent: file.dirtyDraftContent } : {}),
    ...(file.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: file.lastKnownDiskSignature }
      : {})
  }))
  const tabEntries = files.map((file, index) => ({
    id: `tab-file-${index}`,
    entityId: file.filePath,
    groupId: 'grp-1',
    worktreeId: WS_KEY,
    contentType: 'editor' as const,
    label: file.relativePath,
    customLabel: null,
    color: null,
    sortOrder: index,
    createdAt: 100 + index,
    lastFocusedAt: 100 + index
  }))
  return {
    ...getDefaultWorkspaceSession(),
    openFilesByWorktree: { [WS_KEY]: openFiles },
    unifiedTabs: { [WS_KEY]: tabEntries },
    tabGroups: {
      [WS_KEY]: [
        {
          id: 'grp-1',
          worktreeId: WS_KEY,
          activeTabId: tabEntries[0]?.id ?? null,
          tabOrder: tabEntries.map((tab) => tab.id)
        }
      ]
    },
    tabGroupLayouts: {
      [WS_KEY]: { type: 'leaf', groupId: 'grp-1' }
    }
  }
}

/** Publishes a workspace layout from main's stored session using the real loader + publisher. */
function publishFromMainSession(session: WorkspaceSessionState): PublishedWorkspaceLayout {
  const loaded = loadWorkspaceLayoutWithoutReport(
    LOCAL_EXECUTION_HOST_ID,
    session,
    nameBasedLoadContext()
  )
  const workspace = loaded.layout.workspaces[WS_KEY]!
  return publishWorkspaceLayout(
    workspace,
    LOCAL_EXECUTION_HOST_ID,
    loaded.desktopView.editorDrafts[WS_KEY]
  )
}

type SimulatedWindow = {
  readonly name: string
  readonly store: ReturnType<typeof createTestStore>
  cache: WorkspaceLayoutCache
  shown: Set<string>
}

function createWindow(name: string): SimulatedWindow {
  return {
    name,
    store: createTestStore(),
    cache: {},
    shown: new Set()
  }
}

/** Delivers an ownership transfer `layout` frame (new owner) or `removed` frame (old owner) and applies it. */
function deliverOwnerTransfer(
  from: SimulatedWindow | null,
  to: SimulatedWindow,
  session: WorkspaceSessionState
): void {
  const layout = publishFromMainSession(session)
  if (from && from !== to) {
    const nextFromCache = { ...from.cache }
    delete nextFromCache[WS_KEY]
    from.cache = nextFromCache
    from.shown.delete(WS_KEY)
    const removePatch = workspaceLayoutFrameBuildPatch(
      from.store.getState(),
      from.cache,
      [WS_KEY],
      NO_HOLDS
    )
    if (Object.keys(removePatch).length > 0) {
      from.store.setState(removePatch)
    }
    assertEditorBufferInvariant(from.store.getState())
  }
  to.cache = { ...to.cache, [WS_KEY]: layout }
  to.shown.delete(WS_KEY)
  const addPatch = fullLayoutFrameBuildPatch(to.store.getState(), to.cache, [WS_KEY], NO_HOLDS)
  if (Object.keys(addPatch).length > 0) {
    to.store.setState(addPatch)
  }
  to.shown.add(WS_KEY)
  assertEditorBufferInvariant(to.store.getState())
}

/** Delivers an incremental `records` frame diff (as WorkspaceLayoutStream does on a late main session write). */
function deliverRecordsUpdate(target: SimulatedWindow, nextSession: WorkspaceSessionState): void {
  const before = target.cache[WS_KEY]
  const next = publishFromMainSession(nextSession)
  const change = before
    ? diffPublishedLayouts(WS_KEY, indexPublishedLayout(before), indexPublishedLayout(next), next)
    : ({ key: WS_KEY, change: 'layout', layout: next } as const)
  if (!change) {
    return
  }
  const applied = applyWorkspaceLayoutRecordChange(before, change)
  if (!applied) {
    return
  }
  target.cache = { ...target.cache, [WS_KEY]: applied }
  const evidence = new EditorFrameEvidence()
  evidence.observe({ type: 'records', epoch: 'active', seq: 2, workspaces: [change] })
  const patch = workspaceLayoutFrameBuildPatch(target.store.getState(), target.cache, [WS_KEY], {
    ...NO_HOLDS,
    evidence
  })
  if (Object.keys(patch).length > 0) {
    target.store.setState(patch)
  }
  assertEditorBufferInvariant(target.store.getState())
}

describe('layout-frame editor draft hydration across window moves (H1-H4)', () => {
  it('isolates only the last unconfirmed edit, even when it is the first input after release or empty', () => {
    const scope = { keys: new Set([WS_KEY]) }
    const versions = [
      { accepted: 'v5', latest: 'v6' },
      { accepted: undefined, latest: '' },
      { accepted: 'v5', latest: 'v5' }
    ]
    for (const { accepted, latest } of versions) {
      const win = createWindow('source')
      const { getState, setState } = win.store
      setState({
        worktreesByRepo: {
          'repo-a': [
            makeWorktree({ id: WS_KEY, repoId: 'repo-a', hostId: 'local', path: '/ws/alpha' })
          ]
        }
      })
      deliverOwnerTransfer(
        null,
        win,
        buildMainSession([
          { filePath: FILE_A, relativePath: 'server.ts', dirtyDraftContent: accepted }
        ])
      )
      const file = getState().openFiles[0]!
      let published = false
      const stop = provideLayoutFrameWorkspaces((key) => (published ? win.cache[key] : undefined))
      const writer = (trigger: 'user' | 'autosave') =>
        liveEditorSaveWriter(getState(), FILE_A, [FILE_A], trigger, file)
      const transfer = 'move'
      try {
        expect(writer('user')?.id).toBe(FILE_A)
        expect(beginEditorDeparture(getState(), scope, transfer)).toBe(true)
        expect(writer('user')).toBeNull()
        expect(writer('autosave')).toBeNull()
        if (accepted !== undefined) {
          expect(recordEditorDeparture(getState(), scope, transfer)).toBe(false)
        }
        cancelEditorDeparture(transfer)
        expect(writer('user')?.id).toBe(FILE_A)
        published = true
        expect(beginEditorDeparture(getState(), scope, transfer)).toBe(true)
        expect(recordEditorDeparture(getState(), scope, transfer)).toBe(true)
        const dispose = registerPendingEditorFlush(FILE_A, () => {
          getState().setEditorDraft(FILE_A, latest)
          getState().markFileDirty(FILE_A, true)
        })
        flushRemovedEditorBuffers(getState(), {}, [WS_KEY])
        dispose()
        const before = getState()
        const evidence = new EditorFrameEvidence()
        evidence.observe({ type: 'removed', key: WS_KEY })
        setState(workspaceLayoutFrameBuildPatch(before, {}, [WS_KEY], { ...NO_HOLDS, evidence }))
        reconcileEditorFrame(before, win.store, [WS_KEY], evidence, () => true)
        expect(editorTransferHeld(FILE_A)).toBe(false)
        expect(writer('autosave')).toBeNull()
        expect(writer('user')).toBeNull()
        expect(getState().editorDrafts[FILE_A]).toBeUndefined()
        expect(isolatedDrafts().map((entry) => entry.text)).toEqual(
          latest === accepted ? [] : [latest]
        )
        assertEditorBufferInvariant(getState())
      } finally {
        stop()
        cancelEditorDeparture(transfer)
        isolatedDrafts().forEach(discardIsolatedDraft)
      }
    }
  })

  it('keeps an unknown formal disappearance apart from later opens and explicit closes', () => {
    const win = createWindow('source')
    const { getState, setState } = win.store
    const evidence = new EditorFrameEvidence()
    evidence.observe({ type: 'snapshot', workspaces: [] })
    const remove = (text: string, close = false) => {
      deliverOwnerTransfer(
        null,
        win,
        buildMainSession([{ filePath: FILE_A, relativePath: 'server.ts' }])
      )
      getState().setEditorDraft(FILE_A, text)
      getState().markFileDirty(FILE_A, true)
      const before = getState()
      const tab = before.unifiedTabsByWorktree[WS_KEY]![0]!
      const finish = close ? beginPendingTab(tab.id, WS_KEY, FILE_A, { kind: 'close' }) : undefined
      if (close) {
        getState().closeFile(FILE_A, { discardUnsavedDraft: true, captureRecentlyClosed: false })
      }
      setState(workspaceLayoutFrameBuildPatch(before, {}, [WS_KEY], { ...NO_HOLDS, evidence }))
      reconcileEditorFrame(before, win.store, [WS_KEY], evidence, () => true)
      finish?.(tab.id)
      expect(getState().openFiles).toEqual([])
    }
    try {
      remove('')
      const first = isolatedDrafts()[0]!
      expect(first.text).toBe('')
      remove('new')
      remove('discarded', true)
      discardIsolatedDraft(first)
      expect(isolatedDrafts().map((entry) => entry.text)).toEqual(['new'])
      expect(editorIntentsUnsettled({ keys: new Set([WS_KEY]) })).toBe(false)
    } finally {
      isolatedDrafts().forEach(discardIsolatedDraft)
    }
  })

  it('pauses autosave on a missing hydrated baseline until explicit clearance, without treating new local edits as stale', () => {
    const win = createWindow('source')
    const { getState, setState } = win.store
    const spec = { filePath: FILE_A, relativePath: 'server.ts' }
    const dirty = buildMainSession([
      { ...spec, dirtyDraftContent: 'old', lastKnownDiskSignature: 'sig' }
    ])
    const clean = buildMainSession([spec])
    deliverOwnerTransfer(null, win, dirty)
    const layout = publishFromMainSession(clean)
    const evidence = new EditorFrameEvidence()
    evidence.observe({ type: 'snapshot', workspaces: [{ key: WS_KEY, layout }] })
    const snapshot = () =>
      setState(
        fullLayoutFrameBuildPatch(getState(), { [WS_KEY]: layout }, [WS_KEY], {
          ...NO_HOLDS,
          evidence
        })
      )
    snapshot()
    const file = getState().openFiles[0]!
    expect(isAutosaveSuspendedForFile(file)).toBe(true)
    expect(getState().editorDrafts[FILE_A]).toBe('old')
    snapshot()
    expect(getState().openFiles[0]).toBe(file)
    deliverRecordsUpdate(win, clean)
    expect(getState().openFiles[0]?.externalMutation).toBeUndefined()
    expect(getState().editorDrafts[FILE_A]).toBeUndefined()
    deliverRecordsUpdate(win, dirty)
    getState().setEditorDraft(FILE_A, '')
    snapshot()
    expect(getState().editorDrafts[FILE_A]).toBe('')
    expect(getState().openFiles[0]?.externalMutation).toBeUndefined()
    assertEditorBufferInvariant(getState())
  })

  it('distinguishes an explicit draft removal from omission while preserving newer local edits', () => {
    const win = createWindow('main')
    const spec = { filePath: FILE_A, relativePath: 'server.ts' }
    const dirty = buildMainSession([{ ...spec, dirtyDraftContent: 'old' }])
    const clean = buildMainSession([spec])
    deliverOwnerTransfer(null, win, dirty)
    const { getState, setState } = win.store
    setState(
      workspaceLayoutFrameBuildPatch(
        getState(),
        { [WS_KEY]: publishFromMainSession(clean) },
        [WS_KEY],
        NO_HOLDS
      )
    )
    expect(getState().editorDrafts[FILE_A]).toBe('old')
    expect(getState().frameEditorDraftsByFileId[FILE_A]?.draft?.dirtyDraftContent).toBe('old')
    deliverRecordsUpdate(win, clean)
    expect(getState().editorDrafts[FILE_A]).toBeUndefined()
    expect(getState().openFiles[0]?.isDirty).toBe(false)
    deliverRecordsUpdate(win, dirty)
    getState().setEditorDraft(FILE_A, '')
    deliverRecordsUpdate(win, clean)
    expect(getState().editorDrafts[FILE_A]).toBe('')
  })

  it('waits for an editable frame, skips a newly dirty candidate and uses another clean preview', async () => {
    const win = createWindow('main')
    deliverOwnerTransfer(
      null,
      win,
      buildMainSession([
        { filePath: FILE_A, relativePath: 'server.ts' },
        { filePath: FILE_B, relativePath: 'config.ts' }
      ])
    )
    const { getState, setState } = win.store
    const tabs = getState().unifiedTabsByWorktree[WS_KEY]!.map((tab) => ({
      ...tab,
      isPreview: true
    }))
    const nextFile = { ...getState().openFiles[0]!, filePath: '/ws/alpha/next', id: 'next' }
    setState({
      unifiedTabsByWorktree: { [WS_KEY]: tabs },
      openFiles: [...getState().openFiles, nextFile]
    })
    const open = (): Extract<WindowLayoutCommand, { type: 'openEditorTab' }> => ({
      type: 'openEditorTab',
      contentType: 'editor',
      tabId: 'next-tab',
      fileId: nextFile.id,
      groupId: 'grp-1'
    })
    let edited = false
    const dispose = registerEditorFrameFlush(FILE_A, async () => {
      if (edited) {
        getState().setEditorDraft(FILE_A, '')
      }
      return true
    })
    try {
      const first = open()
      await preparePreview(getState, first, WS_KEY)
      expect(first.expectedPreview?.entityId).toBe(FILE_A)
      edited = true
      const second = open()
      await preparePreview(getState, second, WS_KEY)
      expect(second.expectedPreview?.entityId).toBe(FILE_B)
      expect(getState().editorDrafts[FILE_A]).toBe('')
    } finally {
      dispose()
    }
  })

  it('retires superseded waiters without settling a newer proposal, and drains only a relevant release', async () => {
    const outcomes: (string | null)[] = []
    const older = beginPendingTab('fixed', WS_KEY, FILE_A, { kind: 'open', groupId: 'g' })
    afterPendingTab('fixed', (result) => outcomes.push(result))
    const newer = beginPendingTab('fixed', WS_KEY, FILE_B, { kind: 'open', groupId: 'g' })
    older('wrong')
    expect(outcomes).toEqual([null])
    expect(isEntityOpenPending(WS_KEY, FILE_A)).toBe(false)
    expect(isEntityOpenPending(WS_KEY, FILE_B)).toBe(true)
    const finish = trackEditorOpen(WS_KEY, 'fixed', 'g')
    afterPendingTab('fixed', finish)
    const scope = { keys: new Set([WS_KEY]), tabIds: ['fixed'] }
    expect(editorIntentsUnsettled({ ...scope, tabIds: ['terminal'] })).toBe(false)
    expect(editorIntentsUnsettled(scope)).toBe(true)
    const drained = waitForEditorIntents(scope, 500)
    newer('shown')
    await drained
    expect(editorIntentsUnsettled(scope)).toBe(false)
    expect(isEntityOpenPending(WS_KEY, FILE_B)).toBe(false)
  })
  it('resolves the preceding proposal before picking the same-group candidate, including late protection and an empty modified-side draft', async () => {
    const source = createWindow('main')
    const { getState, setState } = source.store
    const settleFirst = beginPendingTab('proposed', WS_KEY, FILE_A, {
      kind: 'open',
      groupId: 'grp-1'
    })
    scheduleEditorProposal(WS_KEY, 'grp-1', 'proposed', () => {})
    const next: Extract<WindowLayoutCommand, { type: 'openEditorTab' }> = {
      type: 'openEditorTab',
      tabId: 'next',
      fileId: FILE_B,
      contentType: 'editor',
      groupId: 'grp-1'
    }
    const settleNext = beginPendingTab('next', WS_KEY, FILE_B, { kind: 'open', groupId: 'grp-1' })
    scheduleEditorProposal(WS_KEY, 'grp-1', 'next', () => preparePreview(getState, next, WS_KEY))
    deliverOwnerTransfer(
      null,
      source,
      buildMainSession([{ filePath: FILE_A, relativePath: 'server.ts' }])
    )
    const original = getState().openFiles[0]!
    const tab = { ...getState().unifiedTabsByWorktree[WS_KEY]![0]!, isPreview: true }
    setState({
      unifiedTabsByWorktree: { [WS_KEY]: [tab] },
      openFiles: [
        original,
        { ...original, filePath: FILE_B, id: FILE_B },
        { ...original, mode: 'diff', id: 'working', diffSource: 'unstaged' }
      ]
    })
    expect(next.expectedPreview).toBeUndefined()
    settleFirst(tab.id)
    await Promise.resolve()
    settleNext(null)
    expect(next.expectedPreview).toEqual({
      tabId: 'tab-file-0',
      entityId: FILE_A,
      groupId: 'grp-1'
    })
    const done = protectPreview(tab)
    expect(canReplaceEditorPreview(getState(), tab)).toBe(false)
    done(true)
    expect(canReplaceEditorPreview(getState(), tab)).toBe(true)
    setState({ editorDrafts: { working: '' } })
    expect(canReplaceEditorPreview(getState(), tab)).toBe(false)
  })

  it('rolls back only a tentative clean record after two overlapping refusals', () => {
    const { getState, setState } = createWindow('main').store
    const file = {
      id: FILE_A,
      filePath: FILE_A,
      worktreeId: WS_KEY,
      mode: 'edit' as const,
      language: 'typescript',
      relativePath: 'server.ts',
      isDirty: false
    }
    const first = editorPlacementIntent(getState, WS_KEY, setState)
    first.register(FILE_A)
    setState({ openFiles: [file] })
    const second = editorPlacementIntent(getState, WS_KEY, setState)
    second.register(FILE_A)
    first.finish(null)
    expect(getState().openFiles).toHaveLength(1)
    second.finish(null)
    expect(getState().openFiles).toEqual([])
    setState({ openFiles: [file] })
    const existing = editorPlacementIntent(getState, WS_KEY, setState)
    existing.register(FILE_A)
    existing.finish(null)
    expect(getState().openFiles).toHaveLength(1)
    assertEditorBufferInvariant(getState())
  })
  it('retains the final empty draft and its buffer when a pending keep loses its view', () => {
    const source = createWindow('main')
    deliverOwnerTransfer(
      null,
      source,
      buildMainSession([{ filePath: FILE_A, relativePath: 'server.ts' }])
    )
    const { getState, setState } = source.store
    const finish = protectPreview(getState().unifiedTabsByWorktree[WS_KEY]![0]!)
    getState().setEditorDraft(FILE_A, '')
    getState().markFileDirty(FILE_A, true)
    const buffer = getState().editorBufferIdOf[FILE_A]!
    setState(workspaceLayoutFrameBuildPatch(getState(), {}, [WS_KEY], NO_HOLDS))
    finish(true)
    expect(getState().editorDrafts[FILE_A]).toBe('')
    expect(getState().editorBuffers[buffer]?.isDirty).toBe(true)
    expect(getState().openFiles[0]?.filePath).toBe(FILE_A)
    assertEditorBufferInvariant(getState())
  })
  it('H1: a quick out-and-back move after saving clean does not resurrect a stale draft', () => {
    const winA = createWindow('main')
    const winB = createWindow('workspace-b')

    const dirtySession = buildMainSession([
      {
        filePath: FILE_A,
        relativePath: 'server.ts',
        dirtyDraftContent: 'unsaved v1',
        lastKnownDiskSignature: 'sig-1'
      }
    ])
    deliverOwnerTransfer(null, winA, dirtySession)
    expect(winA.store.getState().editorDrafts[FILE_A]).toBe('unsaved v1')
    expect(winA.store.getState().openFiles.find((f) => f.id === FILE_A)?.isDirty).toBe(true)

    // Move A -> B, save clean in B, then move B -> A.
    deliverOwnerTransfer(winA, winB, dirtySession)
    expect(winA.store.getState().openFiles).toHaveLength(0)
    expect(winA.store.getState().editorDrafts[FILE_A]).toBeUndefined()

    const cleanSession = buildMainSession([{ filePath: FILE_A, relativePath: 'server.ts' }])
    deliverOwnerTransfer(winB, winA, cleanSession)

    const fileInA = winA.store.getState().openFiles.find((f) => f.id === FILE_A)
    expect(fileInA?.isDirty).toBe(false)
    expect(winA.store.getState().editorDrafts[FILE_A]).toBeUndefined()
  })

  it('H2: late frame draft updates from main apply to an untouched receiving window without clobbering local typing', () => {
    const winA = createWindow('main')
    const winB = createWindow('workspace-b')

    // Commit delivers v1 to winA, then a late editor-frame flush writes v2 + sig-2 to main.
    const commitSession = buildMainSession([
      {
        filePath: FILE_A,
        relativePath: 'server.ts',
        dirtyDraftContent: 'before-frame-flush v1',
        lastKnownDiskSignature: 'sig-1'
      }
    ])
    deliverOwnerTransfer(winB, winA, commitSession)
    expect(winA.store.getState().editorDrafts[FILE_A]).toBe('before-frame-flush v1')

    const lateSession = buildMainSession([
      {
        filePath: FILE_A,
        relativePath: 'server.ts',
        dirtyDraftContent: 'late-frame-flush v2',
        lastKnownDiskSignature: 'sig-2'
      }
    ])
    deliverRecordsUpdate(winA, lateSession)

    const adoptedFile = winA.store.getState().openFiles.find((f) => f.id === FILE_A)
    expect(winA.store.getState().editorDrafts[FILE_A]).toBe('late-frame-flush v2')
    expect(adoptedFile?.isDirty).toBe(true)
    expect(adoptedFile?.lastKnownDiskSignature).toBe('sig-2')

    // Once winA edits locally, a stale echo of an older save must not overwrite local typing.
    winA.store.getState().setEditorDraft(FILE_A, 'local-typing v3')
    deliverRecordsUpdate(winA, commitSession)
    expect(winA.store.getState().editorDrafts[FILE_A]).toBe('local-typing v3')
  })

  it('H5: ABA local edit back to baseline text does not adopt a lagging echo of the intermediate keystroke', () => {
    const winA = createWindow('main')
    const winB = createWindow('workspace-b')

    const baseSession = buildMainSession([
      {
        filePath: FILE_A,
        relativePath: 'server.ts',
        dirtyDraftContent: 'abc',
        lastKnownDiskSignature: 'sig-1'
      }
    ])
    deliverOwnerTransfer(winB, winA, baseSession)
    expect(winA.store.getState().editorDrafts[FILE_A]).toBe('abc')

    // User types 'd' (debounced write of 'abcd' goes out), then backspaces back to 'abc' before echo arrives.
    winA.store.getState().setEditorDraft(FILE_A, 'abcd')
    winA.store.getState().setEditorDraft(FILE_A, 'abc')

    const laggingEchoSession = buildMainSession([
      {
        filePath: FILE_A,
        relativePath: 'server.ts',
        dirtyDraftContent: 'abcd',
        lastKnownDiskSignature: 'sig-1'
      }
    ])
    deliverRecordsUpdate(winA, laggingEchoSession)

    expect(winA.store.getState().editorDrafts[FILE_A]).toBe('abc')
  })

  it('H3: lastKnownDiskSignature survives a window move so saving does not trigger a false conflict', () => {
    const winA = createWindow('main')
    const winB = createWindow('workspace-b')

    const initialSession = buildMainSession([
      {
        filePath: FILE_A,
        relativePath: 'server.ts',
        dirtyDraftContent: 'old edit',
        lastKnownDiskSignature: 'sig-old'
      }
    ])
    deliverOwnerTransfer(null, winA, initialSession)
    deliverOwnerTransfer(winA, winB, initialSession)

    // In winB, the file was saved (new disk signature) and then edited again.
    const savedThenEditedSession = buildMainSession([
      {
        filePath: FILE_A,
        relativePath: 'server.ts',
        dirtyDraftContent: 'edited after save',
        lastKnownDiskSignature: 'sig-after-save'
      }
    ])
    deliverOwnerTransfer(winB, winA, savedThenEditedSession)

    const fileInA = winA.store.getState().openFiles.find((f) => f.id === FILE_A)
    expect(fileInA?.isDirty).toBe(true)
    expect(winA.store.getState().editorDrafts[FILE_A]).toBe('edited after save')
    expect(fileInA?.lastKnownDiskSignature).toBe('sig-after-save')
  })

  it('invariant: after any sequence of moves across windows, each draft newest text and signature survives exactly once', () => {
    const windows = [createWindow('main'), createWindow('project'), createWindow('workspace')]
    const model: Record<string, { content?: string; sig?: string }> = {
      [FILE_A]: { content: 'a-1', sig: 'sig-a1' },
      [FILE_B]: {}
    }
    const buildCurrentSession = (): WorkspaceSessionState =>
      buildMainSession([
        {
          filePath: FILE_A,
          relativePath: 'server.ts',
          ...(model[FILE_A]!.content !== undefined
            ? {
                dirtyDraftContent: model[FILE_A]!.content,
                lastKnownDiskSignature: model[FILE_A]!.sig
              }
            : {})
        },
        {
          filePath: FILE_B,
          relativePath: 'config.ts',
          ...(model[FILE_B]!.content !== undefined
            ? {
                dirtyDraftContent: model[FILE_B]!.content,
                lastKnownDiskSignature: model[FILE_B]!.sig
              }
            : {})
        }
      ])

    const assertGlobalInvariant = (ownerIndex: number): void => {
      for (let i = 0; i < windows.length; i += 1) {
        const state = windows[i]!.store.getState()
        assertEditorBufferInvariant(state)
        for (const filePath of [FILE_A, FILE_B]) {
          const expected = model[filePath]!
          const openFile = state.openFiles.find((f) => f.id === filePath)
          if (i === ownerIndex) {
            expect(openFile).toBeDefined()
            expect(openFile?.isDirty).toBe(expected.content !== undefined)
            expect(state.editorDrafts[filePath]).toBe(expected.content)
            expect(openFile?.lastKnownDiskSignature).toBe(
              expected.content !== undefined ? expected.sig : undefined
            )
          } else {
            expect(openFile).toBeUndefined()
            expect(state.editorDrafts[filePath]).toBeUndefined()
          }
        }
      }
    }

    let owner = 0
    deliverOwnerTransfer(null, windows[owner]!, buildCurrentSession())
    assertGlobalInvariant(owner)

    const steps: (
      | { kind: 'move'; to: number }
      | { kind: 'edit'; file: string; content: string; sig: string }
      | { kind: 'save'; file: string }
      | { kind: 'late-frame'; file: string; content: string; sig: string }
    )[] = [
      { kind: 'move', to: 2 },
      { kind: 'edit', file: FILE_A, content: 'a-2', sig: 'sig-a2' },
      { kind: 'edit', file: FILE_B, content: 'b-1', sig: 'sig-b1' },
      { kind: 'move', to: 1 },
      { kind: 'late-frame', file: FILE_B, content: 'b-2-late', sig: 'sig-b2' },
      { kind: 'save', file: FILE_A },
      { kind: 'move', to: 0 },
      { kind: 'move', to: 2 },
      { kind: 'edit', file: FILE_A, content: 'a-3', sig: 'sig-a3' },
      { kind: 'save', file: FILE_B },
      { kind: 'move', to: 0 },
      { kind: 'late-frame', file: FILE_A, content: 'a-4-late', sig: 'sig-a4' },
      { kind: 'move', to: 1 },
      { kind: 'move', to: 0 }
    ]

    for (const step of steps) {
      if (step.kind === 'edit') {
        model[step.file] = { content: step.content, sig: step.sig }
        const w = windows[owner]!
        w.store.getState().setEditorDraft(step.file, step.content)
        w.store.getState().markFileDirty(step.file, true)
        w.store.getState().setLastKnownDiskSignature(step.file, step.sig)
      } else if (step.kind === 'save') {
        model[step.file] = {}
        const w = windows[owner]!
        w.store.getState().clearEditorDraft(step.file)
        w.store.getState().markFileDirty(step.file, false)
        w.store.getState().setLastKnownDiskSignature(step.file, undefined)
      } else if (step.kind === 'move') {
        deliverOwnerTransfer(windows[owner]!, windows[step.to]!, buildCurrentSession())
        owner = step.to
      } else if (step.kind === 'late-frame') {
        model[step.file] = { content: step.content, sig: step.sig }
        deliverRecordsUpdate(windows[owner]!, buildCurrentSession())
      }
      assertGlobalInvariant(owner)
    }
  })

  it('REVIEW-56106: editing a non-frame file creates no baseline entry and closing/pruning removes stale baselines', () => {
    const winA = createWindow('main')
    // Editing a file that never arrived from a layout frame must not create an orphan baseline entry.
    winA.store.getState().setEditorDraft('/repo/local-only.ts', 'draft')
    expect(winA.store.getState().frameEditorDraftsByFileId['/repo/local-only.ts']).toBeUndefined()

    // Once a file arrives from a frame, closing it locally or receiving a frame without it removes its baseline.
    const session = buildMainSession([
      {
        filePath: FILE_A,
        relativePath: 'server.ts',
        dirtyDraftContent: 'abc',
        lastKnownDiskSignature: 'sig-1'
      }
    ])
    deliverOwnerTransfer(null, winA, session)
    expect(winA.store.getState().frameEditorDraftsByFileId[FILE_A]).toBeDefined()

    winA.store.getState().setEditorDraft(FILE_A, 'abcd')
    expect(winA.store.getState().frameEditorDraftsByFileId[FILE_A]?.locallyEdited).toBe(true)

    // Simulate local removal from openFiles before a frame arrives; the next frame prunes the orphan baseline.
    winA.store.setState({ openFiles: [] })
    deliverRecordsUpdate(winA, buildMainSession([]))
    expect(winA.store.getState().frameEditorDraftsByFileId[FILE_A]).toBeUndefined()
  })
})
