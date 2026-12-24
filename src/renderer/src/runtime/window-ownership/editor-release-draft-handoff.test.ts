import { afterEach, describe, expect, it, vi } from 'vitest'
import { wt } from '../../../../shared/window-ownership/window-ownership.test-fixture'
import { ownedEditorFileId } from '../../../../shared/workspace-session/workspace-session-pane-ownership'
import { buildHydratedEditorSessionState } from '@/store/slices/editor/hydration/hydrated-editor-session-state'
import { publicRuntimeEnvironment } from '../rpc/testing/paired-runtime-environment-test-fixture'
import { provideServerLayoutApplyRoutes } from '../workspace-layout/server/server-layout-apply-routes'
import { createServerLayoutFrameTranslator } from '../workspace-layout/server/server-layout-frame-ids'
import { createServerLayoutApplyRoute } from '../workspace-layout/server/server-layout-stream-policy'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId,
  toSshExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { getDefaultWorkspaceSession } from '../../../../shared/orca-profiles/constants'
import { workspaceIdentityOf } from '../../../../shared/window-ownership/window-claims'
import type {
  ConfirmDraftAdoptionEntry,
  ConfirmDraftAdoptionResult
} from '../../../../shared/window-ownership/window-ownership-contracts'
import {
  editorDiffDraftKey,
  editorFileKey
} from '../../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { PublishedWorkspaceLayout } from '../../../../shared/workspace-layout/published-layout/workspace-layout-published'
import { pureClientDraftTabKey } from '../../../../shared/workspace-session/pure-client-desktop-overlay'
import { settleEditorRecordAfterWrite } from '@/components/editor/save/queue/editor-save-rebaseline'
import { createTestStore } from '@/store/testing/app-store-test-fixture'
import { NO_HELD_TABS } from '@/store/workspace-layout/frames/workspace-layout-frame-held-tabs'
import {
  confirmAdoptedFrameDrafts,
  createFrameEditorDraftAdopter,
  resetDefaultFrameEditorDraftAdopter
} from '../workspace-layout/frames/frame-editor-draft-adoption'
import { provideLayoutFrameWorkspaces } from '../workspace-layout/frames/layout-frame-workspaces'
import { registerActivePureClientOverlay } from '../workspace-layout/server/pure-client-desktop-overlay-registry'
import {
  workspaceLayoutFrameBuildPatch,
  type LayoutFrameBuildHolds
} from '../workspace-layout/frames/workspace-layout-frame-builds'
import { setPureClientPartitionFrozen } from '../web-session-tabs-sync/frame-drawn/frame-drawn-server-workspace-set'
import {
  beginEditorDeparture,
  buildReleaseEditorDrafts,
  cancelEditorDeparture,
  editorDeparture,
  markReleaseDraftsAccepted,
  recordEditorDeparture,
  settleEditorDeparture
} from './editor-release-scope'
import { editorTransferHeld } from './editor-transfer-hold'
import { applyMovedInSessionRehydration } from './window-ownership-move-in-apply'

const WS_KEY = 'repo::/repo'
const NO_HOLDS: LayoutFrameBuildHolds = {
  keepsTerminalLayout: () => false,
  newRowFields: () => null,
  held: NO_HELD_TABS,
  hidesHosted: 'everyHosted',
  bindsRows: true
}

describe('WP3D renderer editor draft handoff invariants', () => {
  afterEach(() => {
    cancelEditorDeparture()
    resetDefaultFrameEditorDraftAdopter()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('releases a restored paired edit only while its exact tab is published to this window', () => {
    const env = 'paired'
    const host = toRuntimeExecutionHostId(env)
    const path = '/repo/doc.ts'
    const id = ownedEditorFileId(path, WS_KEY, env)
    const doc = { filePath: path, relativePath: 'doc.ts', language: 'typescript' }
    const layout: PublishedWorkspaceLayout = {
      worktreeId: WS_KEY,
      groups: [{ id: 'g', tabIds: ['edit'] }],
      tabs: [
        {
          id: 'edit',
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          entityId: ownedEditorFileId(path, WS_KEY, undefined),
          kind: 'editor',
          createdAt: 1,
          color: null,
          customTitle: null
        }
      ],
      editorFiles: [doc],
      browserTabs: []
    }
    const store = createTestStore()
    const session = getDefaultWorkspaceSession()
    const saved = { ...doc, worktreeId: WS_KEY, runtimeEnvironmentId: env }
    session.openFilesByWorktree = { [WS_KEY]: [{ ...saved, mirroredFromRuntimeSession: true }] }
    const worktree = wt(WS_KEY, 'repo', { hostId: host, runtimeOwnerEnvironmentId: env })
    store.setState({
      ...buildHydratedEditorSessionState(session, new Set([WS_KEY]), WS_KEY).state,
      runtimeEnvironments: [publicRuntimeEnvironment({ id: env, runtimeId: 'rt' })],
      worktreesByRepo: { repo: [worktree] }
    })
    const translator = createServerLayoutFrameTranslator(env)
    const editorDrafts = {
      [editorFileKey({ filePath: path })]: { dirtyDraftContent: 'initial', handoffToken: 'inbound' }
    }
    const frame = translator.translate({
      type: 'snapshot',
      epoch: 'ep',
      seq: 1,
      workspaces: [{ key: WS_KEY, layout: { ...layout, editorDrafts } }]
    })
    if (frame.type !== 'snapshot') {
      throw new Error('Expected paired snapshot')
    }
    const shown = frame.workspaces[0]!.layout
    store.setState(
      workspaceLayoutFrameBuildPatch(store.getState(), { [WS_KEY]: shown }, [WS_KEY], NO_HOLDS)
    )
    expect(store.getState().editorDrafts[id]).toBe('initial')
    store.getState().setEditorDraft(id, 'newer')
    const file = store.getState().openFiles.find((entry) => entry.id === id)
    expect(file).toMatchObject({ mirroredFromRuntimeSession: true, runtimeEnvironmentId: env })
    expect(file?.pendingOwnerMigration).toBeFalsy()
    expect(store.getState().editorBufferDetached[id]).toBeUndefined()
    const scope = { keys: new Set([WS_KEY]), tabIds: ['edit'] }
    const build = () =>
      buildReleaseEditorDrafts(store.getState(), scope, [workspaceIdentityOf(host, WS_KEY)])
    expect(build().ok).toBe(false)
    const route = createServerLayoutApplyRoute({
      environmentId: env,
      worktreeId: WS_KEY,
      translator,
      redraw: () => {},
      capabilities: [],
      editorServer: { environmentId: env, runtimeId: 'rt', pairingRevision: 1, epoch: 'ep' }
    })
    const stop = provideServerLayoutApplyRoutes(env, (key) => (key === WS_KEY ? route : null))
    try {
      expect(beginEditorDeparture(store.getState(), scope, 'return')).toBe(true)
      const result = build()
      expect(result).toMatchObject({
        ok: true,
        entries: [
          { kind: 'dirty', authority: 'server', tabIds: ['edit'], dirtyDraftContent: 'newer' }
        ]
      })
      if (result.ok) {
        markReleaseDraftsAccepted('return', result.entries)
        expect(recordEditorDeparture(store.getState(), scope, 'return')).toBe(true)
        store.setState({ editorDrafts: { [id]: 'later' } })
        expect(recordEditorDeparture(store.getState(), scope, 'return')).toBe(false)
      }
      const wrongHost = [workspaceIdentityOf('local', WS_KEY)]
      expect(buildReleaseEditorDrafts(store.getState(), scope, wrongHost).ok).toBe(false)
      translator.translate({ type: 'removed', key: WS_KEY, seq: 2 })
      expect(build().ok).toBe(false)
    } finally {
      stop()
    }
  })

  it('hydrates writable unstaged diff drafts (including empty string), protects newer target edits, and refuses post-accept edits', () => {
    const diffPath = '/repo/src/changed.ts'
    const diffId = `diff:${WS_KEY}:unstaged:${diffPath}`
    const layout: PublishedWorkspaceLayout = {
      worktreeId: WS_KEY,
      groups: [{ id: 'grp-1', tabIds: ['tab-diff'] }],
      tabs: [
        {
          id: 'tab-diff',
          kind: 'diff',
          entityId: diffId,
          executionHostId: 'local',
          createdAt: 1,
          customTitle: null,
          color: null,
          editorView: {
            view: { mode: 'diff', diffSource: 'unstaged' },
            file: {
              worktreeId: WS_KEY,
              filePath: diffPath,
              relativePath: 'src/changed.ts',
              language: 'typescript'
            }
          }
        }
      ],
      editorFiles: [],
      editorDrafts: {
        [editorDiffDraftKey({ filePath: diffPath })]: {
          dirtyDraftContent: '',
          lastKnownDiskSignature: 'sig-diff-empty'
        }
      },
      browserTabs: []
    }

    const store = createTestStore()
    store.setState(
      workspaceLayoutFrameBuildPatch(store.getState(), { [WS_KEY]: layout }, [WS_KEY], NO_HOLDS)
    )
    const diffFile = store.getState().openFiles.find((f) => f.id === diffId)
    expect(diffFile?.mode).toBe('diff')
    expect(diffFile?.isDirty).toBe(true)
    expect(diffFile?.lastKnownDiskSignature).toBe('sig-diff-empty')
    expect(store.getState().editorDrafts[diffId]).toBe('')

    // Target makes a newer local edit; a stale frame update must not clobber it.
    store.getState().setEditorDraft(diffId, 'target-newer')
    store.setState(
      workspaceLayoutFrameBuildPatch(
        store.getState(),
        {
          [WS_KEY]: {
            ...layout,
            editorDrafts: {
              [editorDiffDraftKey({ filePath: diffPath })]: {
                dirtyDraftContent: 'stale-v1',
                lastKnownDiskSignature: 'sig-diff-1'
              }
            }
          }
        },
        [WS_KEY],
        NO_HOLDS
      )
    )
    expect(store.getState().editorDrafts[diffId]).toBe('target-newer')

    // Release acceptance records exact final unstaged diff draft and rejects post-accept edits.
    const scope = { keys: new Set([WS_KEY]), tabIds: ['tab-diff'] }
    const wsId = workspaceIdentityOf('local', WS_KEY)
    expect(beginEditorDeparture(store.getState(), scope, 'tx-diff')).toBe(true)
    const built = buildReleaseEditorDrafts(store.getState(), scope, [wsId])
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.entries).toEqual([
        expect.objectContaining({
          kind: 'dirty',
          mode: 'diff',
          filePath: diffPath,
          dirtyDraftContent: 'target-newer',
          lastKnownDiskSignature: 'sig-diff-empty'
        })
      ])
      markReleaseDraftsAccepted('tx-diff', built.entries)
      expect(recordEditorDeparture(store.getState(), scope, 'tx-diff')).toBe(true)
      store.setState({
        editorDrafts: { ...store.getState().editorDrafts, [diffId]: 'mutated-after-accept' }
      })
      expect(recordEditorDeparture(store.getState(), scope, 'tx-diff')).toBe(false)
    }
    cancelEditorDeparture('tx-diff')
  })

  it('skips move-in session rehydration for frozen pure-client workspaces so last-seen cannot clobber live drafts', () => {
    const envId = 'env-pure-move'
    const hostId = toRuntimeExecutionHostId(envId)
    const wsId = workspaceIdentityOf(hostId, WS_KEY)
    let hydrateCalls = 0
    const fakeState = {
      hydrateWorkspaceSession: () => {
        hydrateCalls += 1
      },
      hydrateEditorSession: () => {},
      hydrateTabsSession: () => {},
      hydrateBrowserSession: () => {}
    }
    setPureClientPartitionFrozen(envId, true)
    try {
      applyMovedInSessionRehydration({
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test inspects hydrateWorkspaceSession call count only
        store: {
          getState: () =>
            fakeState as unknown as ReturnType<
              typeof createTestStore
            >['getState'] extends () => infer S
              ? S
              : never
        },
        isRuntimePartition: true,
        snapshot: { claims: [], ownerByWorkspace: {} },
        entries: [{ identity: wsId, workspaceKey: WS_KEY }],
        stillOwned: [WS_KEY],
        session: getDefaultWorkspaceSession()
      })
      expect(hydrateCalls).toBe(0)
    } finally {
      setPureClientPartitionFrozen(envId, false)
    }
  })

  it('sends content-free tokenized adoption receipts only on real adoption or explicit local mutation, retries failures, and clears overlay before 500ms on save (Items 2 & 3)', async () => {
    vi.useFakeTimers()
    const envId = 'env-adopt-1'
    const hostId = toRuntimeExecutionHostId(envId)
    const filePath = '/srv/repo/doc.ts'
    const ownedId = `editor:${encodeURIComponent(WS_KEY)}:${envId}:${encodeURIComponent(filePath)}`
    const sentBatches: (readonly ConfirmDraftAdoptionEntry[])[] = []
    let failOnce = true
    vi.stubGlobal('window', {
      api: {
        ownership: {
          confirmDraftAdoption: vi.fn(
            async (
              entries: readonly ConfirmDraftAdoptionEntry[]
            ): Promise<ConfirmDraftAdoptionResult> => {
              sentBatches.push(entries)
              if (failOnce) {
                failOnce = false
                return { ok: false, reason: 'transient' }
              }
              return { ok: true, confirmedTokens: entries.map((e) => e.token) }
            }
          )
        }
      }
    })
    const seededKeys: string[] = []
    const flushedNow: boolean[] = []
    registerActivePureClientOverlay(envId, {
      flushAsync: async () => true,
      forgetDraftKeys: () => {},
      seedAdoptedDrafts: (seeds) => seededKeys.push(...seeds.map((s) => s.tabKey)),
      flushNow: () => flushedNow.push(true)
    })
    try {
      const adopter = createFrameEditorDraftAdopter()
      const baseLayout: PublishedWorkspaceLayout = {
        worktreeId: WS_KEY,
        groups: [{ id: 'g1', tabIds: ['tab-1'] }],
        tabs: [
          {
            id: 'tab-1',
            kind: 'editor',
            entityId: ownedId,
            executionHostId: hostId,
            createdAt: 1,
            customTitle: null,
            color: null
          }
        ],
        editorFiles: [
          { filePath, relativePath: 'doc.ts', language: 'typescript', runtimeEnvironmentId: envId }
        ],
        browserTabs: []
      }
      // 1. Unrelated frame without handoffToken produces zero IPCs.
      const store = createTestStore()
      const noTokenLayout: PublishedWorkspaceLayout = {
        ...baseLayout,
        editorDrafts: {
          [editorFileKey({ filePath, runtimeEnvironmentId: envId })]: {
            dirtyDraftContent: 'plain-draft'
          }
        }
      }
      store.setState(
        workspaceLayoutFrameBuildPatch(
          store.getState(),
          { [WS_KEY]: noTokenLayout },
          [WS_KEY],
          NO_HOLDS
        )
      )
      confirmAdoptedFrameDrafts(store.getState(), { [WS_KEY]: noTokenLayout }, [WS_KEY], adopter)
      expect(sentBatches).toHaveLength(0)

      // 2. Clean disk load (clearEditorDraft without reason) + baseline-only frame must NOT confirm.
      store.getState().clearEditorDraft(ownedId)
      store.getState().markFileDirty(ownedId, false)
      const tok1Layout: PublishedWorkspaceLayout = {
        ...baseLayout,
        editorDrafts: {
          [editorFileKey({ filePath, runtimeEnvironmentId: envId })]: {
            dirtyDraftContent: 'handoff-v1',
            lastKnownDiskSignature: 'sig-1',
            handoffToken: 'tok-unadopted',
            handoffHostId: hostId
          }
        }
      }
      store.setState(
        workspaceLayoutFrameBuildPatch(
          store.getState(),
          { [WS_KEY]: tok1Layout },
          [WS_KEY],
          NO_HOLDS
        )
      )
      confirmAdoptedFrameDrafts(store.getState(), { [WS_KEY]: tok1Layout }, [WS_KEY], adopter)
      expect(sentBatches).toHaveLength(0)

      // 3. Fresh target adoption sends content-free token receipt, retries after transient failure, and seeds overlay.
      const targetStore = createTestStore()
      const tok2Layout: PublishedWorkspaceLayout = {
        ...baseLayout,
        editorDrafts: {
          [editorFileKey({ filePath, runtimeEnvironmentId: envId })]: {
            dirtyDraftContent: 'handoff-v2',
            lastKnownDiskSignature: 'sig-2',
            handoffToken: 'tok-adopted',
            handoffHostId: hostId
          }
        }
      }
      targetStore.setState(
        workspaceLayoutFrameBuildPatch(
          targetStore.getState(),
          { [WS_KEY]: tok2Layout },
          [WS_KEY],
          NO_HOLDS
        )
      )
      confirmAdoptedFrameDrafts(targetStore.getState(), { [WS_KEY]: tok2Layout }, [WS_KEY], adopter)
      expect(seededKeys).toEqual([pureClientDraftTabKey(WS_KEY, filePath, 'edit')])
      expect(sentBatches).toHaveLength(1)
      expect('dirtyDraftContent' in sentBatches[0]![0]!).toBe(false)
      expect(sentBatches[0]![0]).toEqual({
        token: 'tok-adopted',
        worktreeId: WS_KEY,
        filePath,
        environmentId: envId,
        executionHostId: hostId,
        mode: 'edit',
        disposition: 'adopted'
      })
      // Transient failure did NOT dedupe; retry succeeds after 150ms and then dedupes.
      await vi.advanceTimersByTimeAsync(150)
      expect(sentBatches).toHaveLength(2)
      confirmAdoptedFrameDrafts(targetStore.getState(), { [WS_KEY]: tok2Layout }, [WS_KEY], adopter)
      expect(sentBatches).toHaveLength(2)

      // 4. Explicit save before 500ms immediately flushes overlay removal and sends 'saved'.
      const liveFile = targetStore.getState().openFiles.find((f) => f.id === ownedId)!
      settleEditorRecordAfterWrite(targetStore, [ownedId], liveFile, 'handoff-v2', false)
      expect(flushedNow.length).toBeGreaterThan(0)
      expect(sentBatches.at(-1)?.[0]?.disposition).toBe('saved')
      adopter.clear()
    } finally {
      registerActivePureClientOverlay(envId, null)
    }
  })

  it('disambiguates colliding bare IDs across different local/SSH Folder workspaces without polluting existing records (Item 4)', () => {
    const sharedPath = '/shared/config.ts'
    const folderLocal = 'folder:local-a'
    const folderSsh = 'folder:ssh-b'
    const sshHost = toSshExecutionHostId('box-1')
    const store = createTestStore()
    store.setState({
      openFiles: [
        {
          id: sharedPath,
          filePath: sharedPath,
          relativePath: 'config.ts',
          worktreeId: folderLocal,
          language: 'typescript',
          mode: 'edit',
          isDirty: false
        }
      ],
      unifiedTabsByWorktree: {
        [folderLocal]: [
          {
            id: 'tab-local',
            entityId: sharedPath,
            worktreeId: folderLocal,
            groupId: 'g-local',
            contentType: 'editor',
            label: 'config.ts',
            isPinned: false,
            isPreview: false,
            sortOrder: 0,
            createdAt: 1,
            customLabel: null,
            color: null,
            executionHostId: LOCAL_EXECUTION_HOST_ID
          }
        ]
      }
    })
    const sshLayout: PublishedWorkspaceLayout = {
      worktreeId: folderSsh,
      groups: [{ id: 'g-ssh', tabIds: ['tab-ssh'] }],
      tabs: [
        {
          id: 'tab-ssh',
          kind: 'editor',
          entityId: sharedPath,
          executionHostId: sshHost,
          createdAt: 2,
          customTitle: null,
          color: null
        }
      ],
      editorFiles: [
        {
          filePath: sharedPath,
          relativePath: 'config.ts',
          language: 'typescript',
          externalSshTargetId: 'box-1'
        }
      ],
      editorDrafts: {
        [editorFileKey({ filePath: sharedPath })]: {
          dirtyDraftContent: 'ssh-dirty',
          lastKnownDiskSignature: 'sig-ssh',
          handoffToken: 'tok-ssh',
          handoffHostId: sshHost
        }
      },
      browserTabs: []
    }
    store.setState(
      workspaceLayoutFrameBuildPatch(
        store.getState(),
        { [folderSsh]: sshLayout },
        [folderSsh],
        NO_HOLDS
      )
    )
    const localRecord = store.getState().openFiles.find((f) => f.worktreeId === folderLocal)!
    const sshRecord = store.getState().openFiles.find((f) => f.worktreeId === folderSsh)!
    expect(localRecord.id).toBe(sharedPath)
    expect(localRecord.isDirty).toBe(false)
    expect(store.getState().editorDrafts[localRecord.id]).toBeUndefined()
    expect(sshRecord.id).not.toBe(sharedPath)
    expect(sshRecord.isDirty).toBe(true)
    expect(store.getState().editorDrafts[sshRecord.id]).toBe('ssh-dirty')
    expect(store.getState().unifiedTabsByWorktree[folderSsh]?.[0]?.entityId).toBe(sshRecord.id)

    // Second frame keeps the same rekeyed ID without bouncing even if local record closes.
    store.setState({
      openFiles: [sshRecord],
      unifiedTabsByWorktree: { [folderSsh]: store.getState().unifiedTabsByWorktree[folderSsh]! }
    })
    store.setState(
      workspaceLayoutFrameBuildPatch(
        store.getState(),
        { [folderSsh]: sshLayout },
        [folderSsh],
        NO_HOLDS
      )
    )
    expect(store.getState().openFiles.find((f) => f.worktreeId === folderSsh)?.id).toBe(
      sshRecord.id
    )
  })

  it('co-moves edit + unstaged diff when only one side is dirty without cross-hydrating modes, and rejects true divergence (Item 5)', () => {
    const filePath = '/repo/src/dual.ts'
    const diffId = `diff:${WS_KEY}:unstaged:${filePath}`
    const layout: PublishedWorkspaceLayout = {
      worktreeId: WS_KEY,
      groups: [{ id: 'g1', tabIds: ['tab-edit', 'tab-diff'] }],
      tabs: [
        {
          id: 'tab-edit',
          kind: 'editor',
          entityId: filePath,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 1,
          customTitle: null,
          color: null
        },
        {
          id: 'tab-diff',
          kind: 'diff',
          entityId: diffId,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 2,
          customTitle: null,
          color: null,
          editorView: {
            view: { mode: 'diff', diffSource: 'unstaged' },
            file: {
              worktreeId: WS_KEY,
              filePath,
              relativePath: 'src/dual.ts',
              language: 'typescript'
            }
          }
        }
      ],
      editorFiles: [{ filePath, relativePath: 'src/dual.ts', language: 'typescript' }],
      editorDrafts: {
        [editorFileKey({ filePath })]: {
          dirtyDraftContent: 'only-edit-dirty',
          handoffToken: 'tok-e'
        }
      },
      browserTabs: []
    }
    const store = createTestStore()
    store.setState(
      workspaceLayoutFrameBuildPatch(store.getState(), { [WS_KEY]: layout }, [WS_KEY], NO_HOLDS)
    )
    // Only edit received the edit draft; unstaged diff stayed clean.
    expect(store.getState().editorDrafts[filePath]).toBe('only-edit-dirty')
    expect(store.getState().editorDrafts[diffId]).toBeUndefined()

    const scope = { keys: new Set([WS_KEY]), tabIds: ['tab-edit', 'tab-diff'] }
    const built = buildReleaseEditorDrafts(store.getState(), scope, [
      workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, WS_KEY)
    ])
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.entries).toHaveLength(2)
      expect(built.entries.find((e) => e.mode === 'edit')?.kind).toBe('dirty')
      expect(built.entries.find((e) => e.mode === 'diff')?.kind).toBe('clean')
    }

    // Partial split (moving only edit while unstaged diff stays) is refused.
    const partial = buildReleaseEditorDrafts(
      store.getState(),
      { keys: new Set([WS_KEY]), tabIds: ['tab-edit'] },
      [workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, WS_KEY)]
    )
    expect(partial).toEqual({ ok: false, reason: 'split_sibling_view' })

    // True divergence (both edit and unstaged diff dirty with different text) is refused.
    store.getState().setEditorDraft(diffId, 'different-diff-edit')
    store.getState().markFileDirty(diffId, true)
    const divergent = buildReleaseEditorDrafts(store.getState(), scope, [
      workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, WS_KEY)
    ])
    expect(divergent).toEqual({ ok: false, reason: 'divergent_related_views' })
  })

  it('preserves local whole-workspace move-in edit + dirty unstaged diff in both Frame->session:get and session:get->Frame orders (Item 6)', () => {
    const wsId = workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, WS_KEY)
    const editPath = '/repo/a.ts'
    const diffPath = '/repo/b.ts'
    const diffId = `diff:${WS_KEY}:unstaged:${diffPath}`
    const frameLayout: PublishedWorkspaceLayout = {
      worktreeId: WS_KEY,
      groups: [{ id: 'g1', tabIds: ['t-edit', 't-diff'] }],
      tabs: [
        {
          id: 't-edit',
          kind: 'editor',
          entityId: editPath,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 1,
          customTitle: null,
          color: null
        },
        {
          id: 't-diff',
          kind: 'diff',
          entityId: diffId,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 2,
          customTitle: null,
          color: null,
          editorView: {
            view: { mode: 'diff', diffSource: 'unstaged' },
            file: {
              worktreeId: WS_KEY,
              filePath: diffPath,
              relativePath: 'b.ts',
              language: 'typescript'
            }
          }
        }
      ],
      editorFiles: [{ filePath: editPath, relativePath: 'a.ts', language: 'typescript' }],
      editorDrafts: {
        [editorFileKey({ filePath: editPath })]: {
          dirtyDraftContent: 'edit-handoff',
          handoffToken: 'tok-edit',
          handoffHostId: LOCAL_EXECUTION_HOST_ID
        },
        [editorDiffDraftKey({ filePath: diffPath })]: {
          dirtyDraftContent: 'diff-handoff',
          handoffToken: 'tok-diff',
          handoffHostId: LOCAL_EXECUTION_HOST_ID
        }
      },
      browserTabs: []
    }
    const persistedSession = {
      ...getDefaultWorkspaceSession(),
      openFilesByWorktree: {
        [WS_KEY]: [
          { filePath: editPath, relativePath: 'a.ts', worktreeId: WS_KEY, language: 'typescript' }
        ]
      },
      unifiedTabs: {
        [WS_KEY]: [
          {
            id: 't-edit',
            entityId: editPath,
            worktreeId: WS_KEY,
            groupId: 'g1',
            contentType: 'editor' as const,
            label: 'a.ts',
            isPinned: false,
            isPreview: false,
            sortOrder: 0,
            createdAt: 1,
            customLabel: null,
            color: null
          }
        ]
      },
      tabGroups: {
        [WS_KEY]: [{ id: 'g1', worktreeId: WS_KEY, activeTabId: 't-edit', tabOrder: ['t-edit'] }]
      }
    }

    // Order 1: Frame arrives FIRST while Main views another workspace, THEN session:get arrives.
    const store1 = createTestStore()
    store1.setState({ activeWorktreeId: 'repo::/other' })
    const stopProvider = provideLayoutFrameWorkspaces((k) =>
      k === WS_KEY ? frameLayout : undefined
    )
    try {
      store1.setState(
        workspaceLayoutFrameBuildPatch(
          store1.getState(),
          { [WS_KEY]: frameLayout },
          [WS_KEY],
          NO_HOLDS
        )
      )
      applyMovedInSessionRehydration({
        store: store1,
        isRuntimePartition: false,
        snapshot: { claims: [], ownerByWorkspace: {}, splitByWorkspace: {} },
        entries: [{ identity: wsId, workspaceKey: WS_KEY }],
        stillOwned: [WS_KEY],
        session: persistedSession
      })
      expect(store1.getState().editorDrafts[diffId]).toBe('diff-handoff')
      expect(store1.getState().editorDrafts[editPath]).toBe('edit-handoff')
      expect(store1.getState().openFiles.some((f) => f.id === diffId && f.isDirty)).toBe(true)
    } finally {
      stopProvider()
    }

    // Order 2: session:get hydrates clean edit FIRST, THEN Frame arrives carrying handoff drafts.
    const store2 = createTestStore()
    store2.setState({ activeWorktreeId: 'repo::/other' })
    applyMovedInSessionRehydration({
      store: store2,
      isRuntimePartition: false,
      snapshot: { claims: [], ownerByWorkspace: {}, splitByWorkspace: {} },
      entries: [{ identity: wsId, workspaceKey: WS_KEY }],
      stillOwned: [WS_KEY],
      session: persistedSession
    })
    expect(store2.getState().editorDrafts[editPath]).toBeUndefined()
    store2.setState(
      workspaceLayoutFrameBuildPatch(
        store2.getState(),
        { [WS_KEY]: frameLayout },
        [WS_KEY],
        NO_HOLDS
      )
    )
    expect(store2.getState().editorDrafts[editPath]).toBe('edit-handoff')
    expect(store2.getState().editorDrafts[diffId]).toBe('diff-handoff')
    expect(store2.getState().frameEditorDraftsByFileId[editPath]?.adoptedToken).toBe('tok-edit')
    expect(store2.getState().frameEditorDraftsByFileId[diffId]?.adoptedToken).toBe('tok-diff')
  })

  it('keeps release freeze active past 5s until desktop settles committed/aborted/unconfirmed via queryOrCancelRelease (Item 8)', async () => {
    vi.useFakeTimers()
    let desktopStatus: 'in-progress' | 'committed' = 'in-progress'
    const queryMock = vi.fn(async () =>
      desktopStatus === 'in-progress'
        ? { status: 'in-progress' as const }
        : { status: 'committed' as const, unmovedTabIds: ['tab-keep'] }
    )
    vi.stubGlobal('window', {
      api: { ownership: { queryOrCancelRelease: queryMock } }
    })
    const filePath = '/repo/slow.ts'
    const store = createTestStore()
    store.setState({
      openFiles: [
        {
          id: filePath,
          filePath,
          relativePath: 'slow.ts',
          worktreeId: WS_KEY,
          language: 'typescript',
          mode: 'edit',
          isDirty: true
        }
      ],
      editorDrafts: { [filePath]: 'slow-remote-commit' },
      unifiedTabsByWorktree: {
        [WS_KEY]: [
          {
            id: 'tab-slow',
            entityId: filePath,
            worktreeId: WS_KEY,
            groupId: 'g1',
            contentType: 'editor',
            label: 'slow.ts',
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
    const tab = store.getState().unifiedTabsByWorktree[WS_KEY]![0]!
    const scope = { keys: new Set([WS_KEY]), tabIds: ['tab-slow'] }
    const wsId = workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, WS_KEY)
    expect(beginEditorDeparture(store.getState(), scope, 'tx-slow-8')).toBe(true)
    const built = buildReleaseEditorDrafts(store.getState(), scope, [wsId])
    expect(built.ok).toBe(true)
    if (built.ok) {
      markReleaseDraftsAccepted('tx-slow-8', built.entries)
    }
    expect(recordEditorDeparture(store.getState(), scope, 'tx-slow-8')).toBe(true)

    // Past 5s (previous blind timer) and past first 8s watchdog query while desktop is still in-progress -> STILL held!
    await vi.advanceTimersByTimeAsync(9_000)
    expect(editorTransferHeld(filePath, 'tx-slow-8')).toBe(true)
    expect(editorDeparture(tab)?.matches(store.getState())).toBe(true)
    expect(queryMock).toHaveBeenCalledTimes(1)

    // Unconfirmed settlement releases hold cleanly while preserving last draft text in store.
    settleEditorDeparture({ transferId: 'tx-slow-8', outcome: 'unconfirmed' }, store.getState())
    expect(editorTransferHeld(filePath, 'tx-slow-8')).toBe(false)
    expect(store.getState().editorDrafts[filePath]).toBe('slow-remote-commit')
    desktopStatus = 'committed'
  })
})
