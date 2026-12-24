import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { workspaceIdentityOf } from '../../../../../shared/window-ownership/window-claims'
import { wt } from '../../../../../shared/window-ownership/window-ownership.test-fixture'
import type {
  PublishedTab,
  PublishedWorkspaceLayout
} from '../../../../../shared/workspace-layout/published-layout/workspace-layout-published'
import { ownedEditorFileId } from '../../../../../shared/workspace-session/workspace-session-pane-ownership'
import { publicRuntimeEnvironment } from '@/runtime/rpc/testing/paired-runtime-environment-test-fixture'
import {
  beginEditorDeparture,
  buildReleaseEditorDrafts,
  cancelEditorDeparture,
  editorDeparture,
  markReleaseDraftsAccepted,
  recordEditorDeparture,
  settleEditorDeparture
} from '@/runtime/window-ownership/editor-release-scope'
import { editorTransferHeld } from '@/runtime/window-ownership/editor-transfer-hold'
import {
  discardIsolatedDraft,
  isolatedDrafts,
  type IsolatedDraft
} from '@/runtime/workspace-layout/frames/editor-draft-quarantine'
import { EditorFrameEvidence } from '@/runtime/workspace-layout/frames/editor-frame-evidence'
import { reconcileEditorFrame } from '@/runtime/workspace-layout/frames/editor-frame-recovery'
import {
  workspaceLayoutFrameBuildPatch,
  type LayoutFrameBuildHolds
} from '@/runtime/workspace-layout/frames/workspace-layout-frame-builds'
import { provideServerLayoutApplyRoutes } from '@/runtime/workspace-layout/server/server-layout-apply-routes'
import { createServerLayoutFrameTranslator } from '@/runtime/workspace-layout/server/server-layout-frame-ids'
import { createServerLayoutApplyRoute } from '@/runtime/workspace-layout/server/server-layout-stream-policy'
import { createTestStore } from '../../testing/app-store-test-fixture'
import { NO_HELD_TABS } from './workspace-layout-frame-held-tabs'

export const FOLD17_ENV = 'env-fold17'
export const FOLD17_HOST = toRuntimeExecutionHostId(FOLD17_ENV)
export const FOLD17_WS = 'repo::/srv/fold17'
export const FOLD17_WS_ID = workspaceIdentityOf(FOLD17_HOST, FOLD17_WS)
export const FOLD17_KEEP_PATH = '/srv/fold17/keep.ts'
export const FOLD17_PATH = '/srv/fold17/subject.ts'
export const FOLD17_FILE_ID = ownedEditorFileId(FOLD17_PATH, FOLD17_WS, FOLD17_ENV)
export const FOLD17_TAB_IDS = ['tab-orig', 'tab-copy-1', 'tab-copy-2'] as const
export const FOLD17_DRAFT = 'seed // SYNTH_FOLD_17_A'
export const FOLD17_MODES = [
  'settle-first',
  'frame-first',
  'legacy-unmoved-folded',
  'edited-after-accept',
  'unaccepted',
  'unconfirmed'
] as const
export type Fold17Mode = (typeof FOLD17_MODES)[number]

const NO_HOLDS: LayoutFrameBuildHolds = {
  keepsTerminalLayout: () => false,
  newRowFields: () => null,
  held: NO_HELD_TABS,
  hidesHosted: 'desktopOnly'
}

function makeDoc(filePath: string) {
  return { filePath, relativePath: filePath.slice(12), language: 'typescript' }
}

function makeEditorTab(id: string, entityId: string): PublishedTab {
  return {
    id,
    kind: 'editor',
    entityId,
    executionHostId: LOCAL_EXECUTION_HOST_ID,
    createdAt: 1,
    customTitle: null,
    color: null
  }
}

export function createFold17SourceHarness() {
  const store = createTestStore()
  const translator = createServerLayoutFrameTranslator(FOLD17_ENV)
  const serverKeepId = ownedEditorFileId(FOLD17_KEEP_PATH, FOLD17_WS, undefined)
  const serverSubjId = ownedEditorFileId(FOLD17_PATH, FOLD17_WS, undefined)
  const preLayout: PublishedWorkspaceLayout = {
    worktreeId: FOLD17_WS,
    groups: [
      { id: 'g-1', tabIds: ['tab-keep', 'tab-orig'] },
      { id: 'g-2', tabIds: ['tab-copy-1'] },
      { id: 'g-3', tabIds: ['tab-copy-2'] }
    ],
    tabs: [
      makeEditorTab('tab-keep', serverKeepId),
      ...FOLD17_TAB_IDS.map((id) => makeEditorTab(id, serverSubjId))
    ],
    editorFiles: [makeDoc(FOLD17_KEEP_PATH), makeDoc(FOLD17_PATH)],
    browserTabs: []
  }
  const postLayout: PublishedWorkspaceLayout = {
    ...preLayout,
    groups: [{ id: 'g-1', tabIds: ['tab-keep'] }],
    tabs: [makeEditorTab('tab-keep', serverKeepId)],
    editorFiles: [makeDoc(FOLD17_KEEP_PATH)]
  }

  store.setState({
    runtimeEnvironments: [publicRuntimeEnvironment({ id: FOLD17_ENV, runtimeId: 'rt' })],
    worktreesByRepo: {
      repo: [wt(FOLD17_WS, 'repo', { hostId: FOLD17_HOST, runtimeOwnerEnvironmentId: FOLD17_ENV })]
    }
  })
  const f9 = translator.translate({
    type: 'snapshot',
    epoch: 'ep',
    seq: 9,
    workspaces: [{ key: FOLD17_WS, layout: preLayout }]
  })
  if (f9.type !== 'snapshot') {
    throw new Error('Expected paired seq 9 snapshot')
  }
  store.setState(
    workspaceLayoutFrameBuildPatch(
      store.getState(),
      { [FOLD17_WS]: f9.workspaces[0]!.layout },
      [FOLD17_WS],
      NO_HOLDS
    )
  )
  store.getState().setEditorDraft(FOLD17_FILE_ID, FOLD17_DRAFT)
  store.getState().markFileDirty(FOLD17_FILE_ID, true)

  const route = createServerLayoutApplyRoute({
    environmentId: FOLD17_ENV,
    worktreeId: FOLD17_WS,
    translator,
    redraw: () => {},
    capabilities: [],
    editorServer: { environmentId: FOLD17_ENV, runtimeId: 'rt', pairingRevision: 1, epoch: 'ep' }
  })
  const stopRoute = provideServerLayoutApplyRoutes(FOLD17_ENV, (key) =>
    key === FOLD17_WS ? route : null
  )

  return {
    store,
    scope: { keys: new Set([FOLD17_WS]), tabIds: [...FOLD17_TAB_IDS] },
    applyPostMoveFrame: () => {
      const before = store.getState()
      const departedTabs = (before.unifiedTabsByWorktree[FOLD17_WS] ?? []).filter((tab) =>
        (FOLD17_TAB_IDS as readonly string[]).includes(tab.id)
      )
      const f10 = translator.translate({
        type: 'records',
        epoch: 'ep',
        seq: 10,
        workspaces: [{ key: FOLD17_WS, change: 'layout', layout: postLayout }]
      })
      if (f10.type !== 'records' || f10.workspaces[0]?.change !== 'layout') {
        throw new Error('Expected paired seq 10 layout change')
      }
      const evidence = new EditorFrameEvidence()
      evidence.observe(f10)
      store.setState(
        workspaceLayoutFrameBuildPatch(
          before,
          { [FOLD17_WS]: f10.workspaces[0].layout },
          [FOLD17_WS],
          { ...NO_HOLDS, evidence }
        )
      )
      reconcileEditorFrame(before, store, [FOLD17_WS], evidence, () => true)
      return departedTabs
    },
    dispose: stopRoute
  }
}

export function runFold17SourceScenario(mode: Fold17Mode): {
  readonly built: ReturnType<typeof buildReleaseEditorDrafts>
  readonly began: boolean
  readonly recorded: boolean
  readonly remainingTabIds: readonly string[]
  readonly remainingFilePaths: readonly string[]
  readonly remainingDraft: string | undefined
  readonly stillHeld: boolean
  readonly anyDepartureRemaining: boolean
  readonly quarantine: readonly IsolatedDraft[]
  readonly finalState: ReturnType<ReturnType<typeof createTestStore>['getState']>
} {
  const tx = `tx-fold17-${mode}`
  const { store, scope, applyPostMoveFrame, dispose } = createFold17SourceHarness()
  try {
    const began = beginEditorDeparture(store.getState(), scope, tx)
    const built = buildReleaseEditorDrafts(store.getState(), scope, [FOLD17_WS_ID])
    let recorded = false
    if (built.ok) {
      if (mode === 'unaccepted') {
        recorded = recordEditorDeparture(store.getState(), scope, tx)
        cancelEditorDeparture(tx)
      } else {
        markReleaseDraftsAccepted(tx, built.entries)
        recorded = recordEditorDeparture(store.getState(), scope, tx)
      }
    }
    if (mode === 'edited-after-accept') {
      store.getState().setEditorDraft(FOLD17_FILE_ID, `${FOLD17_DRAFT} // newer`)
    }
    const notice =
      mode === 'unconfirmed'
        ? { transferId: tx, outcome: 'unconfirmed' as const }
        : mode === 'legacy-unmoved-folded'
          ? {
              transferId: tx,
              outcome: 'committed' as const,
              movedTabIds: ['tab-orig'],
              unmovedTabIds: ['tab-copy-1', 'tab-copy-2']
            }
          : { transferId: tx, outcome: 'committed' as const, movedTabIds: [...FOLD17_TAB_IDS] }
    if (mode !== 'frame-first' && mode !== 'unaccepted') {
      settleEditorDeparture(notice, store.getState())
    }
    const departedTabs = applyPostMoveFrame()
    if (mode === 'frame-first') {
      settleEditorDeparture(notice, store.getState())
    }
    const finalState = store.getState()
    return {
      built,
      began,
      recorded,
      remainingTabIds: (finalState.unifiedTabsByWorktree[FOLD17_WS] ?? []).map((t) => t.id),
      remainingFilePaths: finalState.openFiles.map((f) => f.filePath),
      remainingDraft: finalState.editorDrafts[FOLD17_FILE_ID],
      stillHeld: editorTransferHeld(FOLD17_FILE_ID),
      anyDepartureRemaining: departedTabs.some((t) => editorDeparture(t) !== undefined),
      quarantine: [...isolatedDrafts()],
      finalState
    }
  } finally {
    dispose()
    cancelEditorDeparture(tx)
    isolatedDrafts().forEach(discardIsolatedDraft)
  }
}
