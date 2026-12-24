// Real-path state-machine tests for WP3D r2 Groups 2 (dual-workspace host rekey),
// 3 (all-share records stale draft cleanup), and 4 (blocked overlay retry + adopter cleanup).

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId,
  toSshExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../../../shared/window-ownership/window-claims'
import { editorFileKey } from '../../../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { PublishedWorkspaceLayout } from '../../../../../shared/workspace-layout/published-layout/workspace-layout-published'
import type { WorkspaceLayoutChangeFrame } from '../../../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import {
  pureClientDraftTabKey,
  type PureClientDesktopOverlayPatch
} from '../../../../../shared/workspace-session/pure-client-desktop-overlay'
import type { PersistedOpenFile } from '../../../../../shared/workspace-session/workspace-session-state-types'
import {
  fullLayoutFrameBuildPatch,
  workspaceLayoutFrameBuildPatch,
  type LayoutFrameBuildHolds
} from '@/runtime/workspace-layout/frames/workspace-layout-frame-builds'
import { createServerLayoutFrameTranslator } from '@/runtime/workspace-layout/server/server-layout-frame-ids'
import { createPureClientDesktopOverlaySync } from '@/runtime/workspace-layout/server/pure-client-desktop-overlay-sync'
import { registerActivePureClientOverlay } from '@/runtime/workspace-layout/server/pure-client-desktop-overlay-registry'
import {
  activeFrameEditorDraftAdopterCount,
  createFrameEditorDraftAdopter
} from '@/runtime/workspace-layout/frames/frame-editor-draft-adoption'
import { openWorkspaceLayoutFrameSync } from '@/runtime/workspace-layout/frames/workspace-layout-frame-sync'
import {
  beginEditorDeparture,
  buildReleaseEditorDrafts,
  cancelEditorDeparture,
  markReleaseDraftsAccepted,
  recordEditorDeparture
} from '@/runtime/window-ownership/editor-release-scope'
import { editorTransferHeld } from '@/runtime/window-ownership/editor-transfer-hold'
import {
  FOLD17_DRAFT,
  FOLD17_ENV,
  FOLD17_KEEP_PATH,
  FOLD17_MODES,
  FOLD17_PATH,
  FOLD17_TAB_IDS,
  FOLD17_WS,
  runFold17SourceScenario
} from './frame-editor-fold17.test-fixture'
import { MutableWorkspaceLayoutCache, type WorkspaceLayoutCache } from '../workspace-layout-cache'
import { createTestStore } from '../../testing/app-store-test-fixture'
import { assertEditorBufferInvariant } from '../../slices/editor/buffers/editor-buffer-record-lifecycle'
import { NO_HELD_TABS } from './workspace-layout-frame-held-tabs'

const SHARED_PATH = '/shared/app.ts'
const WS_LOCAL = 'folder::/local/proj'
const WS_SSH = 'folder::/ssh/proj'
const SSH_TARGET = 'box-1'
const SSH_HOST = toSshExecutionHostId(SSH_TARGET)

const NO_HOLDS: LayoutFrameBuildHolds = {
  keepsTerminalLayout: () => false,
  newRowFields: () => null,
  held: NO_HELD_TABS,
  hidesHosted: 'desktopOnly'
}

function makeDualHostCache(): WorkspaceLayoutCache {
  return {
    [WS_LOCAL]: {
      worktreeId: WS_LOCAL,
      groups: [{ id: 'g-local', tabIds: ['tab-local'] }],
      tabs: [
        {
          id: 'tab-local',
          kind: 'editor',
          entityId: SHARED_PATH,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 1,
          customTitle: null,
          color: null
        }
      ],
      editorFiles: [{ filePath: SHARED_PATH, relativePath: 'app.ts', language: 'typescript' }],
      editorDrafts: {
        [editorFileKey({ filePath: SHARED_PATH })]: {
          dirtyDraftContent: 'local-v1',
          lastKnownDiskSignature: 'sig-local'
        }
      },
      browserTabs: []
    },
    [WS_SSH]: {
      worktreeId: WS_SSH,
      groups: [{ id: 'g-ssh', tabIds: ['tab-ssh'] }],
      tabs: [
        {
          id: 'tab-ssh',
          kind: 'editor',
          entityId: SHARED_PATH,
          executionHostId: SSH_HOST,
          createdAt: 2,
          customTitle: null,
          color: null
        }
      ],
      editorFiles: [
        {
          filePath: SHARED_PATH,
          relativePath: 'app.ts',
          language: 'typescript',
          externalSshTargetId: SSH_TARGET
        }
      ],
      editorDrafts: {
        [editorFileKey({ filePath: SHARED_PATH })]: {
          dirtyDraftContent: 'ssh-v1',
          lastKnownDiskSignature: 'sig-ssh'
        }
      },
      browserTabs: []
    }
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  cancelEditorDeparture()
})

describe('WP3D r2 Group 2: dual-workspace full snapshot per-host rekeying', () => {
  it('keeps local and direct-SSH bare paths distinct across empty full build, reverse-order full resubscribe, and incremental build', () => {
    const cache = makeDualHostCache()
    const store = createTestStore()

    // 1. Empty initial store, batched full snapshot [WS_LOCAL, WS_SSH].
    store.setState(fullLayoutFrameBuildPatch(store.getState(), cache, [WS_LOCAL, WS_SSH], NO_HOLDS))
    const s1 = store.getState()
    assertEditorBufferInvariant(s1)
    const localTab1 = s1.unifiedTabsByWorktree[WS_LOCAL]![0]!
    const sshTab1 = s1.unifiedTabsByWorktree[WS_SSH]![0]!
    expect(localTab1.entityId).not.toBe(sshTab1.entityId)
    const localFile1 = s1.openFiles.find((f) => f.id === localTab1.entityId)
    const sshFile1 = s1.openFiles.find((f) => f.id === sshTab1.entityId)
    expect(localFile1?.worktreeId).toBe(WS_LOCAL)
    expect(localFile1?.externalSshTargetId).toBeUndefined()
    expect(sshFile1?.worktreeId).toBe(WS_SSH)
    expect(sshFile1?.externalSshTargetId).toBe(SSH_TARGET)
    expect(s1.editorDrafts[localTab1.entityId]).toBe('local-v1')
    expect(s1.editorDrafts[sshTab1.entityId]).toBe('ssh-v1')
    expect(s1.activeFileIdByWorktree[WS_LOCAL]).toBe(localTab1.entityId)
    expect(s1.activeFileIdByWorktree[WS_SSH]).toBe(sshTab1.entityId)
    expect(s1.editorBufferIdOf[localTab1.entityId]).not.toBe(s1.editorBufferIdOf[sshTab1.entityId])

    // 2. Local edits in both hosts, then REVERSE-ORDER full snapshot resubscribe [WS_SSH, WS_LOCAL].
    store.getState().setEditorDraft(localTab1.entityId, 'local-v2-edited')
    store.getState().setEditorDraft(sshTab1.entityId, 'ssh-v2-edited')
    store.setState(fullLayoutFrameBuildPatch(store.getState(), cache, [WS_SSH, WS_LOCAL], NO_HOLDS))
    const s2 = store.getState()
    assertEditorBufferInvariant(s2)
    expect(s2.unifiedTabsByWorktree[WS_LOCAL]![0]!.entityId).toBe(localTab1.entityId)
    expect(s2.unifiedTabsByWorktree[WS_SSH]![0]!.entityId).toBe(sshTab1.entityId)
    expect(s2.editorDrafts[localTab1.entityId]).toBe('local-v2-edited')
    expect(s2.editorDrafts[sshTab1.entityId]).toBe('ssh-v2-edited')
    expect(s2.activeFileIdByWorktree[WS_LOCAL]).toBe(localTab1.entityId)
    expect(s2.activeFileIdByWorktree[WS_SSH]).toBe(sshTab1.entityId)
    expect(s2.frameEditorDraftsByFileId[localTab1.entityId]?.draft?.dirtyDraftContent).toBe(
      'local-v1'
    )
    expect(s2.frameEditorDraftsByFileId[sshTab1.entityId]?.draft?.dirtyDraftContent).toBe('ssh-v1')

    // 3. Incremental single-workspace build of WS_SSH into a store that already holds WS_LOCAL on bare path.
    const storeInc = createTestStore()
    storeInc.setState(fullLayoutFrameBuildPatch(storeInc.getState(), cache, [WS_LOCAL], NO_HOLDS))
    storeInc.setState(
      workspaceLayoutFrameBuildPatch(storeInc.getState(), cache, [WS_SSH], NO_HOLDS)
    )
    const s3 = storeInc.getState()
    assertEditorBufferInvariant(s3)
    const incLocal = s3.unifiedTabsByWorktree[WS_LOCAL]![0]!.entityId
    const incSsh = s3.unifiedTabsByWorktree[WS_SSH]![0]!.entityId
    expect(incLocal).toBe(SHARED_PATH)
    expect(incSsh).not.toBe(SHARED_PATH)
    expect(s3.editorDrafts[incLocal]).toBe('local-v1')
    expect(s3.editorDrafts[incSsh]).toBe('ssh-v1')
  })

  it('refuses frame draft hydration when an incoming file host contradicts its tab executionHostId', () => {
    const cache = makeDualHostCache()
    const badCache: WorkspaceLayoutCache = {
      [WS_SSH]: {
        ...cache[WS_SSH]!,
        tabs: [{ ...cache[WS_SSH]!.tabs[0]!, executionHostId: LOCAL_EXECUTION_HOST_ID }]
      }
    }
    const store = createTestStore()
    store.setState(fullLayoutFrameBuildPatch(store.getState(), badCache, [WS_SSH], NO_HOLDS))
    const state = store.getState()
    expect(state.openFiles).toHaveLength(1)
    expect(state.openFiles[0]!.isDirty).toBe(false)
    expect(state.editorDrafts[state.openFiles[0]!.id]).toBeUndefined()
  })
})

describe('WP3D r2 Group 3: all-share incremental records evict stale drafts and tokens on close/reopen', () => {
  it('evicts discarded and saved drafts + handoffToken on all-share records delta so reopening stays clean while keeping sibling drafts', () => {
    for (const mode of ['discard', 'save'] as const) {
      const ENV = `env-b2-${mode}`
      const HOST = toRuntimeExecutionHostId(ENV)
      const WS = 'repo::/srv/b2'
      const PATH_X = '/srv/b2/x.ts'
      const PATH_Y = '/srv/b2/y.ts'
      const token = `tok-move-back-${mode}`
      const serverKeyX = editorFileKey({ filePath: PATH_X })
      const serverKeyY = editorFileKey({ filePath: PATH_Y })
      const desktopKeyX = editorFileKey({ filePath: PATH_X, runtimeEnvironmentId: ENV })
      const desktopKeyY = editorFileKey({ filePath: PATH_Y, runtimeEnvironmentId: ENV })
      const translator = createServerLayoutFrameTranslator(ENV)
      const rendererCache = new MutableWorkspaceLayoutCache()
      const store = createTestStore()
      const initialLayout: PublishedWorkspaceLayout = {
        worktreeId: WS,
        groups: [{ id: 'g-1', tabIds: ['tab-y', 'tab-x'] }],
        tabs: [
          {
            id: 'tab-y',
            kind: 'editor',
            entityId: PATH_Y,
            executionHostId: 'local',
            createdAt: 1,
            customTitle: null,
            color: null
          },
          {
            id: 'tab-x',
            kind: 'editor',
            entityId: PATH_X,
            executionHostId: 'local',
            createdAt: 2,
            customTitle: null,
            color: null
          }
        ],
        editorFiles: [
          { filePath: PATH_Y, relativePath: 'y.ts', language: 'ts' },
          { filePath: PATH_X, relativePath: 'x.ts', language: 'ts' }
        ],
        editorDrafts: {
          [serverKeyX]: {
            dirtyDraftContent: `dirty-moved-back-${mode}`,
            lastKnownDiskSignature: 'sig-x',
            handoffToken: token,
            handoffHostId: HOST
          },
          [serverKeyY]: {
            dirtyDraftContent: 'keep-y-dirty',
            lastKnownDiskSignature: 'sig-y'
          }
        },
        browserTabs: []
      }
      const snapFrame: WorkspaceLayoutChangeFrame = {
        type: 'snapshot',
        epoch: 'ep-b2',
        seq: 1,
        workspaces: [{ key: WS, layout: initialLayout }]
      }
      rendererCache.apply(translator.translate(snapFrame))
      store.setState(
        fullLayoutFrameBuildPatch(store.getState(), rendererCache.current, [WS], NO_HOLDS)
      )
      expect(rendererCache.get(WS)?.editorDrafts?.[desktopKeyX]?.dirtyDraftContent).toBe(
        `dirty-moved-back-${mode}`
      )
      expect(rendererCache.get(WS)?.editorDrafts?.[desktopKeyX]?.handoffToken).toBe(token)
      const initialX = store.getState().openFiles.find((f) => f.filePath === PATH_X)
      expect(initialX?.isDirty).toBe(true)
      expect(store.getState().editorDrafts[initialX!.id]).toBe(`dirty-moved-back-${mode}`)
      expect(store.getState().frameEditorDraftsByFileId[initialX!.id]?.adoptedToken).toBe(token)

      // Matches the all-share close records delta emitted by RemoteServerWindowFanout (verified in Main test).
      const closeFrame: WorkspaceLayoutChangeFrame = {
        type: 'records',
        epoch: 'ep-b2',
        seq: 2,
        workspaces: [
          {
            key: WS,
            change: 'records',
            workspace: { worktreeId: WS, groups: [{ id: 'g-1', tabIds: ['tab-y'] }] },
            tabs: { removed: ['tab-x'], order: ['tab-y'] },
            editorFiles: { removed: [serverKeyX], order: [serverKeyY] },
            editorDrafts: { removed: [serverKeyX] }
          }
        ]
      }
      rendererCache.apply(translator.translate(closeFrame))
      store.setState(
        workspaceLayoutFrameBuildPatch(store.getState(), rendererCache.current, [WS], NO_HOLDS)
      )
      expect(rendererCache.get(WS)?.editorDrafts?.[desktopKeyX]).toBeUndefined()
      expect(rendererCache.get(WS)?.editorDrafts?.[desktopKeyY]?.dirtyDraftContent).toBe(
        'keep-y-dirty'
      )
      expect(store.getState().openFiles.some((f) => f.filePath === PATH_X)).toBe(false)

      const reopenFrame: WorkspaceLayoutChangeFrame = {
        type: 'records',
        epoch: 'ep-b2',
        seq: 3,
        workspaces: [
          {
            key: WS,
            change: 'records',
            workspace: { worktreeId: WS, groups: [{ id: 'g-1', tabIds: ['tab-y', 'tab-x'] }] },
            tabs: {
              set: [
                {
                  id: 'tab-x',
                  kind: 'editor',
                  entityId: PATH_X,
                  executionHostId: 'local',
                  createdAt: 3,
                  customTitle: null,
                  color: null
                }
              ],
              order: ['tab-y', 'tab-x']
            },
            editorFiles: {
              set: [{ filePath: PATH_X, relativePath: 'x.ts', language: 'ts' }],
              order: [serverKeyY, serverKeyX]
            }
          }
        ]
      }
      rendererCache.apply(translator.translate(reopenFrame))
      store.setState(
        workspaceLayoutFrameBuildPatch(store.getState(), rendererCache.current, [WS], NO_HOLDS)
      )
      const reopenedX = store.getState().openFiles.find((f) => f.filePath === PATH_X)
      const keptY = store.getState().openFiles.find((f) => f.filePath === PATH_Y)
      expect(reopenedX?.isDirty).toBe(false)
      expect(store.getState().editorDrafts[reopenedX!.id]).toBeUndefined()
      expect(
        store.getState().frameEditorDraftsByFileId[reopenedX!.id]?.adoptedToken
      ).toBeUndefined()
      expect(store.getState().editorDrafts[keptY!.id]).toBe('keep-y-dirty')
    }
  })
})

describe('WP3D r2 Group 4: blocked overlay flush during adoption retry and stream adopter cleanup', () => {
  it('rolls back blocked X2 write while handoff is pending and flushes latest X2 (or discard) once adoption retry confirms', async () => {
    vi.useFakeTimers()
    const ENV = 'env-b3-retry'
    const HOST = toRuntimeExecutionHostId(ENV)
    const WS = 'repo::/srv/b3'
    const FILE = '/srv/b3/app.ts'
    const FILE_ID = `editor:${encodeURIComponent(WS)}:${encodeURIComponent(ENV)}:${encodeURIComponent(FILE)}`
    const TAB_KEY = pureClientDraftTabKey(WS, FILE, 'edit')

    const storedDrafts = new Map<string, PersistedOpenFile>([
      [
        TAB_KEY,
        {
          filePath: FILE,
          relativePath: 'app.ts',
          worktreeId: WS,
          language: 'typescript',
          runtimeEnvironmentId: ENV,
          dirtyDraftContent: 'X1',
          lastKnownDiskSignature: 'sig-1'
        }
      ]
    ])
    let pendingHandoff = true
    let confirmAttempts = 0
    vi.stubGlobal('window', {
      api: {
        ownership: {
          confirmDraftAdoption: vi.fn(async (entries: readonly { token: string }[]) => {
            confirmAttempts += 1
            if (confirmAttempts < 2) {
              return { ok: false, reason: 'backend_unavailable' }
            }
            pendingHandoff = false
            return { ok: true, confirmedTokens: entries.map((e) => e.token) }
          })
        }
      }
    })

    const store = createTestStore()
    const overlaySync = createPureClientDesktopOverlaySync(ENV, {
      debounceMs: 500,
      // Mirrors Main's session:save-pure-client-desktop-overlay contract (returns false while pending handoff defers the write).
      sendPatch: (_envId: string, patch: PureClientDesktopOverlayPatch) => {
        const touchesPending =
          pendingHandoff &&
          (patch.draftsSet?.[TAB_KEY] !== undefined ||
            patch.draftsRemove?.includes(TAB_KEY) === true)
        if (touchesPending) {
          return false
        }
        for (const key of patch.draftsRemove ?? []) {
          storedDrafts.delete(key)
        }
        for (const [key, value] of Object.entries(patch.draftsSet ?? {})) {
          storedDrafts.set(key, value)
        }
        return true
      }
    })
    registerActivePureClientOverlay(ENV, {
      flushAsync: overlaySync.flushAsync,
      forgetDraftKeys: overlaySync.forgetDraftKeys,
      seedAdoptedDrafts: overlaySync.seedAdoptedDrafts,
      flushNow: overlaySync.flush,
      getLatestState: () => store.getState()
    })

    const frameCache: WorkspaceLayoutCache = {
      [WS]: {
        worktreeId: WS,
        groups: [{ id: 'g-1', tabIds: ['tab-x'] }],
        tabs: [
          {
            id: 'tab-x',
            kind: 'editor',
            entityId: FILE_ID,
            executionHostId: HOST,
            createdAt: 1,
            customTitle: null,
            color: null
          }
        ],
        editorFiles: [
          {
            filePath: FILE,
            relativePath: 'app.ts',
            language: 'typescript',
            runtimeEnvironmentId: ENV
          }
        ],
        editorDrafts: {
          [editorFileKey({ filePath: FILE, runtimeEnvironmentId: ENV })]: {
            dirtyDraftContent: 'X1',
            lastKnownDiskSignature: 'sig-1',
            handoffToken: 'tok-x1',
            handoffHostId: HOST
          }
        },
        browserTabs: []
      }
    }

    try {
      store.setState(fullLayoutFrameBuildPatch(store.getState(), frameCache, [WS], NO_HOLDS))
      const adopter = createFrameEditorDraftAdopter(() => store.getState())
      adopter.confirm(store.getState(), frameCache, [WS])
      await vi.advanceTimersByTimeAsync(10)
      expect(confirmAttempts).toBe(1)
      expect(pendingHandoff).toBe(true)

      store.getState().setEditorDraft(FILE_ID, 'X2-target-edit')
      overlaySync.sync(store.getState())
      overlaySync.flush(store.getState())
      await Promise.resolve()
      expect(storedDrafts.get(TAB_KEY)?.dirtyDraftContent).toBe('X1')

      await vi.advanceTimersByTimeAsync(200)
      expect(confirmAttempts).toBe(2)
      expect(pendingHandoff).toBe(false)
      expect(storedDrafts.get(TAB_KEY)?.dirtyDraftContent).toBe('X2-target-edit')

      // Explicit discard after adoption clears the overlay bucket cleanly.
      store.getState().clearEditorDraft(FILE_ID, { reason: 'discard' })
      store.getState().markFileDirty(FILE_ID, false)
      overlaySync.flush(store.getState())
      await Promise.resolve()
      expect(storedDrafts.get(TAB_KEY)).toBeUndefined()

      adopter.clear()
    } finally {
      registerActivePureClientOverlay(ENV, null)
      overlaySync.dispose()
    }
  })

  it('keeps Y2->Y1 undo, first-dirty discard, overlapping async receipts, and adopter.clear() safe on mixed deferred batches (r3 B2)', async () => {
    vi.useFakeTimers()
    const ENV = 'env-b2-mixed-renderer'
    const HOST = toRuntimeExecutionHostId(ENV)
    const WS = 'repo::/srv/mixed-r'
    const FILE_X = '/srv/mixed-r/x.ts'
    const FILE_Y = '/srv/mixed-r/y.ts'
    const FILE_Z = '/srv/mixed-r/z.ts'
    const idOf = (p: string) =>
      `editor:${encodeURIComponent(WS)}:${encodeURIComponent(ENV)}:${encodeURIComponent(p)}`
    const ID_X = idOf(FILE_X)
    const ID_Y = idOf(FILE_Y)
    const ID_Z = idOf(FILE_Z)
    const KEY_X = pureClientDraftTabKey(WS, FILE_X, 'edit')
    const KEY_Y = pureClientDraftTabKey(WS, FILE_Y, 'edit')
    const KEY_Z = pureClientDraftTabKey(WS, FILE_Z, 'edit')

    const storedDrafts = new Map<string, PersistedOpenFile>([
      [
        KEY_X,
        {
          filePath: FILE_X,
          relativePath: 'x.ts',
          worktreeId: WS,
          language: 'typescript',
          runtimeEnvironmentId: ENV,
          dirtyDraftContent: 'X1',
          lastKnownDiskSignature: 'sig-x'
        }
      ],
      [
        KEY_Y,
        {
          filePath: FILE_Y,
          relativePath: 'y.ts',
          worktreeId: WS,
          language: 'typescript',
          runtimeEnvironmentId: ENV,
          dirtyDraftContent: 'Y1',
          lastKnownDiskSignature: 'sig-y'
        }
      ]
    ])
    let pendingHandoff = true
    let confirmCalls = 0
    const pendingCallbacks: {
      deferAsync: ((ok: boolean) => void) | null
      lateConfirm: ((v: { ok: true; confirmedTokens: string[] }) => void) | null
    } = { deferAsync: null, lateConfirm: null }
    vi.stubGlobal('window', {
      api: {
        ownership: {
          confirmDraftAdoption: vi.fn((entries: readonly { token: string }[]) => {
            confirmCalls += 1
            if (confirmCalls === 1) {
              return Promise.resolve({ ok: false, reason: 'backend_unavailable' })
            }
            if (confirmCalls === 2) {
              pendingHandoff = false
              return Promise.resolve({ ok: true, confirmedTokens: entries.map((e) => e.token) })
            }
            return new Promise<{ ok: true; confirmedTokens: string[] }>((resolve) => {
              pendingCallbacks.lateConfirm = resolve
            })
          })
        }
      }
    })

    const store = createTestStore()
    let holdFirstSendAsync = true
    const overlaySync = createPureClientDesktopOverlaySync(ENV, {
      debounceMs: 500,
      // Mirrors Main's atomic draft sub-batch pre-check (verified in Main test).
      sendPatch: (_envId: string, patch: PureClientDesktopOverlayPatch) => {
        const touchesPending =
          pendingHandoff &&
          (patch.draftsSet?.[KEY_X] !== undefined || patch.draftsRemove?.includes(KEY_X) === true)
        if (touchesPending) {
          if (holdFirstSendAsync) {
            holdFirstSendAsync = false
            return new Promise<boolean>((resolve) => {
              pendingCallbacks.deferAsync = resolve
            })
          }
          return false
        }
        for (const key of patch.draftsRemove ?? []) {
          storedDrafts.delete(key)
        }
        for (const [key, value] of Object.entries(patch.draftsSet ?? {})) {
          storedDrafts.set(key, value)
        }
        return true
      }
    })
    registerActivePureClientOverlay(ENV, {
      flushAsync: overlaySync.flushAsync,
      forgetDraftKeys: overlaySync.forgetDraftKeys,
      seedAdoptedDrafts: overlaySync.seedAdoptedDrafts,
      flushNow: overlaySync.flush,
      getLatestState: () => store.getState()
    })

    const frameCache: WorkspaceLayoutCache = {
      [WS]: {
        worktreeId: WS,
        groups: [{ id: 'g-1', tabIds: ['tab-x', 'tab-y', 'tab-z'] }],
        tabs: [
          {
            id: 'tab-x',
            kind: 'editor',
            entityId: ID_X,
            executionHostId: HOST,
            createdAt: 1,
            customTitle: null,
            color: null
          },
          {
            id: 'tab-y',
            kind: 'editor',
            entityId: ID_Y,
            executionHostId: HOST,
            createdAt: 2,
            customTitle: null,
            color: null
          },
          {
            id: 'tab-z',
            kind: 'editor',
            entityId: ID_Z,
            executionHostId: HOST,
            createdAt: 3,
            customTitle: null,
            color: null
          }
        ],
        editorFiles: [
          {
            filePath: FILE_X,
            relativePath: 'x.ts',
            language: 'typescript',
            runtimeEnvironmentId: ENV
          },
          {
            filePath: FILE_Y,
            relativePath: 'y.ts',
            language: 'typescript',
            runtimeEnvironmentId: ENV
          },
          {
            filePath: FILE_Z,
            relativePath: 'z.ts',
            language: 'typescript',
            runtimeEnvironmentId: ENV
          }
        ],
        editorDrafts: {
          [editorFileKey({ filePath: FILE_X, runtimeEnvironmentId: ENV })]: {
            dirtyDraftContent: 'X1',
            lastKnownDiskSignature: 'sig-x',
            handoffToken: 'tok-mix-x1',
            handoffHostId: HOST
          },
          [editorFileKey({ filePath: FILE_Y, runtimeEnvironmentId: ENV })]: {
            dirtyDraftContent: 'Y1',
            lastKnownDiskSignature: 'sig-y'
          }
        },
        browserTabs: []
      }
    }

    try {
      store.setState(fullLayoutFrameBuildPatch(store.getState(), frameCache, [WS], NO_HOLDS))
      overlaySync.seedAdoptedDrafts([
        { tabKey: KEY_Y, draft: 'Y1', entry: storedDrafts.get(KEY_Y)! }
      ])
      const adopter = createFrameEditorDraftAdopter(() => store.getState())
      adopter.confirm(store.getState(), frameCache, [WS])
      await vi.advanceTimersByTimeAsync(10)
      expect(confirmCalls).toBe(1)

      // Mixed batch: edit X -> X2, Y -> Y2, and first-time dirty Z -> Z1 while X1 handoff is still pending.
      store.getState().setEditorDraft(ID_X, 'X2')
      store.getState().setEditorDraft(ID_Y, 'Y2')
      store.getState().setEditorDraft(ID_Z, 'Z1-dirty')
      store.getState().markFileDirty(ID_Z, true)
      overlaySync.flush(store.getState())
      expect(pendingCallbacks.deferAsync).not.toBeNull()

      // Before the deferred async receipt resolves, undo Y2 -> Y1 and explicitly discard Z.
      store.getState().setEditorDraft(ID_Y, 'Y1')
      store.getState().clearEditorDraft(ID_Z, { reason: 'discard' })
      store.getState().markFileDirty(ID_Z, false)

      // Confirm succeeds while the earlier mixed send is still settling false (overlapping async receipts).
      await vi.advanceTimersByTimeAsync(160)
      expect(confirmCalls).toBe(2)
      expect(pendingHandoff).toBe(false)
      pendingCallbacks.deferAsync!(false)
      await vi.advanceTimersByTimeAsync(0)

      expect(storedDrafts.get(KEY_X)?.dirtyDraftContent).toBe('X2')
      expect(storedDrafts.get(KEY_Y)?.dirtyDraftContent).toBe('Y1')
      expect(storedDrafts.get(KEY_Z)).toBeUndefined()

      // Late confirmDraftAdoption callback settling after adopter.clear() must be ignored.
      adopter.clear()
      const adopter2 = createFrameEditorDraftAdopter(() => store.getState())
      adopter2.confirm(store.getState(), frameCache, [WS])
      expect(confirmCalls).toBe(3)
      adopter2.clear()
      store.getState().setEditorDraft(ID_X, 'X3-after-clear')
      pendingCallbacks.lateConfirm?.({ ok: true, confirmedTokens: ['tok-mix-x1'] })
      await vi.advanceTimersByTimeAsync(0)
      expect(storedDrafts.get(KEY_X)?.dirtyDraftContent).toBe('X2')
    } finally {
      registerActivePureClientOverlay(ENV, null)
      overlaySync.dispose()
    }
  })

  it('disposes stream adopter on workspace-layout-frame-sync close and retries transient backend query errors before unconfirming', async () => {
    vi.useFakeTimers()
    const baselineCount = activeFrameEditorDraftAdopterCount()
    const store = createTestStore()
    const sync = openWorkspaceLayoutFrameSync(store, {
      target: { kind: 'local' },
      draws: () => () => true
    })
    expect(activeFrameEditorDraftAdopterCount()).toBe(baselineCount + 1)
    sync.release()
    expect(activeFrameEditorDraftAdopterCount()).toBe(baselineCount + 1)
    sync.close()
    expect(activeFrameEditorDraftAdopterCount()).toBe(baselineCount)

    const queryMock = vi.fn(async () => {
      throw new Error('transient rpc error')
    })
    vi.stubGlobal('window', { api: { ownership: { queryOrCancelRelease: queryMock } } })
    const wsId: WorkspaceIdentity = workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, WS_LOCAL)
    store.setState({
      openFiles: [
        {
          id: SHARED_PATH,
          filePath: SHARED_PATH,
          relativePath: 'app.ts',
          worktreeId: WS_LOCAL,
          language: 'typescript',
          mode: 'edit',
          isDirty: true
        }
      ],
      editorDrafts: { [SHARED_PATH]: 'keep-me' },
      unifiedTabsByWorktree: {
        [WS_LOCAL]: [
          {
            id: 'tab-1',
            entityId: SHARED_PATH,
            worktreeId: WS_LOCAL,
            groupId: 'g-1',
            contentType: 'editor',
            label: 'app.ts',
            isPinned: false,
            isPreview: false,
            sortOrder: 0,
            createdAt: 1,
            customLabel: null,
            color: null
          }
        ]
      }
    })
    const scope = { keys: new Set([WS_LOCAL]), tabIds: ['tab-1'] }
    expect(beginEditorDeparture(store.getState(), scope, 'tx-transient')).toBe(true)
    const built = buildReleaseEditorDrafts(store.getState(), scope, [wsId])
    expect(built.ok).toBe(true)
    if (built.ok) {
      markReleaseDraftsAccepted('tx-transient', built.entries)
    }
    expect(recordEditorDeparture(store.getState(), scope, 'tx-transient')).toBe(true)
    await vi.advanceTimersByTimeAsync(8_100)
    expect(queryMock).toHaveBeenCalledTimes(1)
    expect(editorTransferHeld(SHARED_PATH, 'tx-transient')).toBe(true)
    await vi.advanceTimersByTimeAsync(4_100)
    expect(queryMock).toHaveBeenCalledTimes(2)
    expect(editorTransferHeld(SHARED_PATH, 'tx-transient')).toBe(true)
    await vi.advanceTimersByTimeAsync(4_100)
    expect(queryMock).toHaveBeenCalledTimes(3)
    expect(editorTransferHeld(SHARED_PATH, 'tx-transient')).toBe(false)
    expect(store.getState().editorDrafts[SHARED_PATH]).toBe('keep-me')
    expect(wsId).toContain(WS_LOCAL)
  })

  it('C17 fold: three same-file splits produce zero quarantine in settle-first and frame-first when all three settle moved, while preserving protection on unmoved/edited/unaccepted drafts', () => {
    for (const mode of FOLD17_MODES) {
      const res = runFold17SourceScenario(mode)
      expect(res.began).toBe(true)
      expect(res.built.ok).toBe(true)
      if (res.built.ok) {
        expect(res.built.entries).toHaveLength(1)
        expect(res.built.entries[0]).toMatchObject({
          kind: 'dirty',
          authority: 'server',
          dirtyDraftContent: FOLD17_DRAFT
        })
        expect(new Set(res.built.entries[0]!.tabIds)).toEqual(new Set(FOLD17_TAB_IDS))
      }
      expect(res.recorded).toBe(mode !== 'unaccepted')
      assertEditorBufferInvariant(res.finalState)
      expect(res.remainingTabIds).toEqual(['tab-keep'])
      expect(res.remainingFilePaths).toEqual([FOLD17_KEEP_PATH])
      expect(res.remainingDraft).toBeUndefined()
      expect(res.stillHeld).toBe(false)
      expect(res.anyDepartureRemaining).toBe(false)
      const expectedText =
        mode === 'edited-after-accept'
          ? `${FOLD17_DRAFT} // newer`
          : mode === 'settle-first' || mode === 'frame-first'
            ? null
            : FOLD17_DRAFT
      expect(res.quarantine).toEqual(
        expectedText
          ? [
              expect.objectContaining({
                owner: FOLD17_WS,
                environment: FOLD17_ENV,
                path: FOLD17_PATH,
                text: expectedText
              })
            ]
          : []
      )
    }
  })
})
