// Main-side state-machine invariants for WP3D r2 Groups 3 (all-share records stale draft cleanup)
// and 4 (blocked overlay patch deferral while pending handoff or uncertain transfer is active).

import { describe, expect, it } from 'vitest'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId
} from '../../../shared/execution-host/execution-host'
import { MAIN_WINDOW_KEY } from '../../../shared/window-ownership/window-claims'
import type { WorkspaceShare } from '../../../shared/window-ownership/window-group-claims'
import {
  editorDiffDraftKey,
  editorFileKey
} from '../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { EditorDraft } from '../../../shared/workspace-layout/persistence/workspace-layout-beside'
import type {
  PublishedTab,
  PublishedWorkspaceLayout
} from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import { applyWorkspaceLayoutRecordChange } from '../../../shared/workspace-layout/published-layout/workspace-layout-records'
import type { WorkspaceLayoutStreamFrame } from '../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import { pureClientDraftTabKey } from '../../../shared/workspace-session/pure-client-desktop-overlay'
import {
  WindowLayoutSubscriptionPool,
  type LayoutListener
} from '../terminal/surface/window-layout-subscription-pool'
import { RemoteServerDesktopOverlayStore } from './remote-server-desktop-overlay-store'
import { RemoteServerLayoutCache } from './remote-server-layout-cache'
import { createEditorDraftOverlayGuards } from './remote-server-overlay-drafts'
import type { RemoteDraftHandoffGuard } from './remote-server-overlay-editor-drafts'
import { RemoteServerWindowFanout } from './remote-server-window-fanout'

describe('WP3D r2 Main overlay & all-share records invariants', () => {
  it('emits editorDrafts removal on all-share records close without full layout so reopen stays clean while keeping sibling drafts', () => {
    for (const mode of ['discard', 'save'] as const) {
      const ENV = `env-b2-main-${mode}`
      const HOST = toRuntimeExecutionHostId(ENV)
      const WS = 'repo::/srv/b2'
      const PATH_X = '/srv/b2/x.ts'
      const PATH_Y = '/srv/b2/y.ts'
      const keyX = editorFileKey({ filePath: PATH_X })
      const keyY = editorFileKey({ filePath: PATH_Y })
      const tabKeyX = pureClientDraftTabKey(WS, PATH_X, 'edit')
      const tabKeyY = pureClientDraftTabKey(WS, PATH_Y, 'edit')
      const overlayStore = new RemoteServerDesktopOverlayStore(60_000)
      const cache = new RemoteServerLayoutCache(ENV)
      let activeToken: string | null = `tok-move-back-${mode}`
      const shareByWin: Record<string, WorkspaceShare> = {
        [MAIN_WINDOW_KEY]: { kind: 'all' }
      }
      overlayStore.applyPatch(ENV, MAIN_WINDOW_KEY, {
        draftsSet: {
          [tabKeyX]: {
            filePath: PATH_X,
            relativePath: 'x.ts',
            worktreeId: WS,
            language: 'ts',
            runtimeEnvironmentId: ENV,
            dirtyDraftContent: `dirty-moved-back-${mode}`,
            lastKnownDiskSignature: 'sig-x'
          },
          [tabKeyY]: {
            filePath: PATH_Y,
            relativePath: 'y.ts',
            worktreeId: WS,
            language: 'ts',
            runtimeEnvironmentId: ENV,
            dirtyDraftContent: 'keep-y-dirty',
            lastKnownDiskSignature: 'sig-y'
          }
        }
      })
      const fanout = new RemoteServerWindowFanout(
        cache,
        (win) => shareByWin[win] ?? { kind: 'none' },
        () => {},
        () => overlayStore.getMerged(ENV),
        (win, wsKey) => {
          const bucket = overlayStore.getWindowDraftsForWorkspace(ENV, win, wsKey)
          const out = new Map<string, EditorDraft>()
          for (const [k, f] of bucket ?? []) {
            if (f.dirtyDraftContent !== undefined) {
              out.set(k, {
                dirtyDraftContent: f.dirtyDraftContent,
                ...(f.lastKnownDiskSignature !== undefined
                  ? { lastKnownDiskSignature: f.lastKnownDiskSignature }
                  : {}),
                ...(k === tabKeyX && activeToken
                  ? { handoffToken: activeToken, handoffHostId: HOST }
                  : {})
              })
            }
          }
          return out.size > 0 ? out : undefined
        }
      )

      const received: WorkspaceLayoutStreamFrame[] = []
      const sub = fanout.subscribe({
        subscriptionId: 'sub-main',
        windowKey: MAIN_WINDOW_KEY,
        emit: (frame) => received.push(frame)
      })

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
        browserTabs: []
      }

      const snap = cache.applyFrame({
        type: 'snapshot',
        epoch: 'ep-b2',
        seq: 1,
        workspaces: [{ key: WS, layout: initialLayout }]
      })
      if (snap.kind !== 'resync') {
        fanout.fanout(snap)
      }
      const snapWs = received[0]?.type === 'snapshot' ? received[0].workspaces[0] : undefined
      expect(snapWs?.layout.editorDrafts?.[keyX]).toEqual({
        dirtyDraftContent: `dirty-moved-back-${mode}`,
        lastKnownDiskSignature: 'sig-x',
        handoffToken: `tok-move-back-${mode}`,
        handoffHostId: HOST
      })
      expect(snapWs?.layout.editorDrafts?.[keyY]?.dirtyDraftContent).toBe('keep-y-dirty')

      activeToken = null
      overlayStore.clearDraft(ENV, MAIN_WINDOW_KEY, tabKeyX)
      const closeApplied = cache.applyFrame({
        type: 'records',
        epoch: 'ep-b2',
        seq: 2,
        workspaces: [
          {
            key: WS,
            change: 'records',
            workspace: { worktreeId: WS, groups: [{ id: 'g-1', tabIds: ['tab-y'] }] },
            tabs: { removed: ['tab-x'], order: ['tab-y'] },
            editorFiles: { removed: [keyX], order: [keyY] }
          }
        ]
      })
      if (closeApplied.kind !== 'resync') {
        fanout.fanout(closeApplied)
      }
      const closeFrame = received.at(-1)
      expect(closeFrame?.type).toBe('records')
      const closeChange = closeFrame?.type === 'records' ? closeFrame.workspaces[0] : undefined
      expect(closeChange?.change).toBe('records')
      if (closeChange?.change === 'records') {
        expect(closeChange.editorDrafts?.removed).toEqual([keyX])
        expect(closeChange.editorDrafts?.set).toBeUndefined()
      }

      const reopenApplied = cache.applyFrame({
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
              order: [keyY, keyX]
            }
          }
        ]
      })
      if (reopenApplied.kind !== 'resync') {
        fanout.fanout(reopenApplied)
      }
      const reopenFrame = received.at(-1)
      const reopenChange = reopenFrame?.type === 'records' ? reopenFrame.workspaces[0] : undefined
      expect(reopenChange?.change).toBe('records')
      if (reopenChange?.change === 'records') {
        expect(reopenChange.editorDrafts).toBeUndefined()
      }

      sub.unsubscribe()
      overlayStore.dispose()
    }
  })

  it('invokes onDeferred and preserves X1 while handoff or uncertain transfer blocks overlay writes, then accepts X2 and discard', () => {
    const ENV = 'env-b3-main'
    const WS = 'repo::/srv/b3'
    const FILE = '/srv/b3/app.ts'
    const TAB_KEY = pureClientDraftTabKey(WS, FILE, 'edit')
    const overlayStore = new RemoteServerDesktopOverlayStore()
    const cache = new RemoteServerLayoutCache(ENV)
    const isLive = (win: string) => win === 'win-b'
    const shareFor = (): WorkspaceShare => ({ kind: 'all' })

    cache.applyFrame({
      type: 'snapshot',
      epoch: 'ep-b3',
      seq: 1,
      workspaces: [
        {
          key: WS,
          layout: {
            worktreeId: WS,
            groups: [{ id: 'g-1', tabIds: ['tab-x'] }],
            tabs: [
              {
                id: 'tab-x',
                kind: 'editor',
                entityId: FILE,
                executionHostId: 'local',
                createdAt: 1,
                customTitle: null,
                color: null
              }
            ],
            editorFiles: [{ filePath: FILE, relativePath: 'app.ts', language: 'typescript' }],
            browserTabs: []
          }
        }
      ]
    })

    overlayStore.applyPatch(ENV, 'win-b', {
      draftsSet: {
        [TAB_KEY]: {
          filePath: FILE,
          relativePath: 'app.ts',
          worktreeId: WS,
          language: 'typescript',
          runtimeEnvironmentId: ENV,
          dirtyDraftContent: 'X1',
          lastKnownDiskSignature: 'sig-1'
        }
      }
    })

    let pendingHandoff = true
    let uncertain = false
    const handoffGuard: RemoteDraftHandoffGuard = {
      hasPendingHandoffForWindow: (_env, win, _ws, path, mode = 'edit') =>
        pendingHandoff && win === 'win-b' && path === FILE && mode === 'edit',
      hasHandoffForOtherWindow: () => false,
      hasUncertainDraft: (_env, _ws, path, mode = 'edit') =>
        uncertain && path === FILE && mode === 'edit'
    }

    const deferredOnPending: string[] = []
    overlayStore.applyPatch(
      ENV,
      'win-b',
      {
        draftsSet: {
          [TAB_KEY]: {
            filePath: FILE,
            relativePath: 'app.ts',
            worktreeId: WS,
            language: 'typescript',
            runtimeEnvironmentId: ENV,
            dirtyDraftContent: 'X2-target-edit',
            lastKnownDiskSignature: 'sig-1'
          }
        }
      },
      isLive,
      undefined,
      createEditorDraftOverlayGuards(cache, shareFor, ENV, 'win-b', handoffGuard, (k) => {
        deferredOnPending.push(k)
      })
    )
    expect(deferredOnPending).toEqual([TAB_KEY])
    expect(
      overlayStore.getWindowDraftsForWorkspace(ENV, 'win-b', WS, isLive)?.get(TAB_KEY)
        ?.dirtyDraftContent
    ).toBe('X1')

    pendingHandoff = false
    uncertain = true
    const deferredOnUncertain: string[] = []
    overlayStore.applyPatch(
      ENV,
      'win-b',
      { draftsRemove: [TAB_KEY] },
      isLive,
      undefined,
      createEditorDraftOverlayGuards(cache, shareFor, ENV, 'win-b', handoffGuard, (k) => {
        deferredOnUncertain.push(k)
      })
    )
    expect(deferredOnUncertain).toEqual([TAB_KEY])
    expect(
      overlayStore.getWindowDraftsForWorkspace(ENV, 'win-b', WS, isLive)?.get(TAB_KEY)
        ?.dirtyDraftContent
    ).toBe('X1')

    uncertain = false
    const deferredAfterConfirm: string[] = []
    overlayStore.applyPatch(
      ENV,
      'win-b',
      {
        draftsSet: {
          [TAB_KEY]: {
            filePath: FILE,
            relativePath: 'app.ts',
            worktreeId: WS,
            language: 'typescript',
            runtimeEnvironmentId: ENV,
            dirtyDraftContent: 'X2-target-edit',
            lastKnownDiskSignature: 'sig-1'
          }
        }
      },
      isLive,
      undefined,
      createEditorDraftOverlayGuards(cache, shareFor, ENV, 'win-b', handoffGuard, (k) => {
        deferredAfterConfirm.push(k)
      })
    )
    expect(deferredAfterConfirm).toEqual([])
    expect(
      overlayStore.getWindowDraftsForWorkspace(ENV, 'win-b', WS, isLive)?.get(TAB_KEY)
        ?.dirtyDraftContent
    ).toBe('X2-target-edit')

    overlayStore.applyPatch(
      ENV,
      'win-b',
      { draftsRemove: [TAB_KEY] },
      isLive,
      undefined,
      createEditorDraftOverlayGuards(cache, shareFor, ENV, 'win-b', handoffGuard, (k) => {
        deferredAfterConfirm.push(k)
      })
    )
    expect(deferredAfterConfirm).toEqual([])
    expect(
      overlayStore.getWindowDraftsForWorkspace(ENV, 'win-b', WS, isLive)?.get(TAB_KEY)
    ).toBeUndefined()

    overlayStore.dispose()
  })

  it('defers the entire draft sub-batch atomically when one key is blocked while still applying browser pages independently (r3 B2)', () => {
    const ENV = 'env-b2-mixed'
    const WS = 'repo::/srv/mixed'
    const FILE_X = '/srv/mixed/x.ts'
    const FILE_Y = '/srv/mixed/y.ts'
    const FILE_Z = '/srv/mixed/z.ts'
    const keyX = pureClientDraftTabKey(WS, FILE_X, 'edit')
    const keyY = pureClientDraftTabKey(WS, FILE_Y, 'edit')
    const keyZ = pureClientDraftTabKey(WS, FILE_Z, 'edit')
    const overlayStore = new RemoteServerDesktopOverlayStore()
    const cache = new RemoteServerLayoutCache(ENV)
    const isLive = (win: string) => win === 'win-b'
    const shareFor = (): WorkspaceShare => ({ kind: 'all' })
    const handoffGuard: RemoteDraftHandoffGuard = {
      hasPendingHandoffForWindow: (_env, win, _ws, path, mode = 'edit') =>
        win === 'win-b' && path === FILE_X && mode === 'edit',
      hasHandoffForOtherWindow: () => false
    }
    overlayStore.applyPatch(ENV, 'win-b', {
      draftsSet: {
        [keyX]: {
          filePath: FILE_X,
          relativePath: 'x.ts',
          worktreeId: WS,
          language: 'ts',
          runtimeEnvironmentId: ENV,
          dirtyDraftContent: 'X1'
        },
        [keyY]: {
          filePath: FILE_Y,
          relativePath: 'y.ts',
          worktreeId: WS,
          language: 'ts',
          runtimeEnvironmentId: ENV,
          dirtyDraftContent: 'Y1'
        }
      }
    })
    const browserPage = {
      id: 'page-1',
      workspaceId: 'br-1',
      worktreeId: WS,
      url: 'https://example.test',
      title: 'Docs',
      loading: false,
      faviconUrl: null,
      canGoBack: false,
      canGoForward: false,
      loadError: null,
      createdAt: 1,
      browserRuntimeEnvironmentId: null
    }
    const deferred: string[] = []
    overlayStore.applyPatch(
      ENV,
      'win-b',
      {
        draftsSet: {
          [keyX]: {
            filePath: FILE_X,
            relativePath: 'x.ts',
            worktreeId: WS,
            language: 'ts',
            runtimeEnvironmentId: ENV,
            dirtyDraftContent: 'X2'
          },
          [keyY]: {
            filePath: FILE_Y,
            relativePath: 'y.ts',
            worktreeId: WS,
            language: 'ts',
            runtimeEnvironmentId: ENV,
            dirtyDraftContent: 'Y2'
          },
          [keyZ]: {
            filePath: FILE_Z,
            relativePath: 'z.ts',
            worktreeId: WS,
            language: 'ts',
            runtimeEnvironmentId: ENV,
            dirtyDraftContent: 'Z-first-dirty'
          }
        },
        browserPagesSet: { 'br-1': [browserPage] }
      },
      isLive,
      undefined,
      createEditorDraftOverlayGuards(cache, shareFor, ENV, 'win-b', handoffGuard, (k) =>
        deferred.push(k)
      )
    )
    expect(deferred).toEqual([keyX])
    const bucket = overlayStore.getWindowDraftsForWorkspace(ENV, 'win-b', WS, isLive)
    expect(bucket?.get(keyX)?.dirtyDraftContent).toBe('X1')
    expect(bucket?.get(keyY)?.dirtyDraftContent).toBe('Y1')
    expect(bucket?.get(keyZ)).toBeUndefined()
    expect(overlayStore.getMerged(ENV)?.browserPagesByWorkspace?.['br-1']).toEqual([browserPage])
    overlayStore.dispose()
  })

  it('evicts adopted local unstaged Diff draft on last-reference close while keeping edit and sibling Diff drafts intact (r3 B1)', () => {
    const WS = 'repo::/local/wt'
    const PATH_X = '/local/wt/doc.ts'
    const diffKey = editorDiffDraftKey({ filePath: PATH_X })
    const editKey = editorFileKey({ filePath: PATH_X })
    const diffView = {
      view: { mode: 'diff' as const, diffSource: 'unstaged' as const },
      file: { worktreeId: WS, filePath: PATH_X, relativePath: 'doc.ts', language: 'ts' }
    }
    let shownLayout: PublishedWorkspaceLayout = {
      worktreeId: WS,
      groups: [{ id: 'g-1', tabIds: ['tab-edit', 'tab-diff-1', 'tab-diff-2'] }],
      tabs: [
        {
          id: 'tab-edit',
          kind: 'editor',
          entityId: PATH_X,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 1,
          customTitle: null,
          color: null
        },
        {
          id: 'tab-diff-1',
          kind: 'diff',
          entityId: `diff:unstaged:${PATH_X}`,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 2,
          customTitle: null,
          color: null,
          editorView: diffView
        },
        {
          id: 'tab-diff-2',
          kind: 'diff',
          entityId: `diff:unstaged:${PATH_X}:2`,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 3,
          customTitle: null,
          color: null,
          editorView: diffView
        }
      ],
      editorFiles: [{ filePath: PATH_X, relativePath: 'doc.ts', language: 'ts' }],
      browserTabs: []
    }
    let handoffActive = true
    const streamRef: { listener: LayoutListener | null } = { listener: null }
    const pool = new WindowLayoutSubscriptionPool({
      epoch: 'ep-local',
      getShownLayout: (k) => (k === WS ? shownLayout : undefined),
      getWorkspaceEditorDrafts: (k) =>
        k === WS
          ? {
              [editKey]: { dirtyDraftContent: 'edit-v1', lastKnownDiskSignature: 'sig-edit' },
              ...(handoffActive
                ? {
                    [diffKey]: {
                      dirtyDraftContent: 'diff-v1',
                      lastKnownDiskSignature: 'sig-diff',
                      handoffToken: 'tok-diff-1',
                      handoffHostId: LOCAL_EXECUTION_HOST_ID
                    }
                  }
                : {})
            }
          : undefined,
      homeHostId: () => LOCAL_EXECUTION_HOST_ID,
      logFailure: () => {}
    })
    let receiverCache: PublishedWorkspaceLayout | undefined
    const emitted: WorkspaceLayoutStreamFrame[] = []
    const sub = pool.subscribe(
      {
        windowKey: MAIN_WINDOW_KEY,
        shareOf: () => ({ kind: 'all' }),
        onEvent: (event) => {
          emitted.push(event)
          if (event.type === 'records') {
            for (const change of event.workspaces) {
              if (change.key === WS) {
                receiverCache = applyWorkspaceLayoutRecordChange(receiverCache, change) ?? undefined
              }
            }
          }
        }
      },
      (listener) => {
        streamRef.listener = listener
        return {
          snapshot: [{ key: WS, layout: shownLayout }],
          seq: 1,
          epoch: 'ep-local',
          unsubscribe: () => {}
        }
      }
    )
    receiverCache = sub.snapshot[0]!.layout
    expect(receiverCache.editorDrafts?.[diffKey]?.dirtyDraftContent).toBe('diff-v1')
    expect(receiverCache.editorDrafts?.[diffKey]?.handoffToken).toBe('tok-diff-1')

    // Target confirms adoption -> handoff map clears & pool moves diffKey off baseline without clearing live Diff.
    handoffActive = false
    pool.forgetAdoptedDraftKeys(MAIN_WINDOW_KEY, WS, [diffKey])

    // Closing sibling tab-diff-1 while tab-diff-2 stays open must NOT emit editorDrafts.removed.
    shownLayout = {
      ...shownLayout,
      groups: [{ id: 'g-1', tabIds: ['tab-edit', 'tab-diff-2'] }],
      tabs: shownLayout.tabs.filter((t) => t.id !== 'tab-diff-1')
    }
    streamRef.listener!({
      type: 'records',
      epoch: 'ep-local',
      seq: 2,
      workspaces: [
        {
          key: WS,
          change: 'records',
          workspace: { worktreeId: WS, groups: shownLayout.groups },
          tabs: { removed: ['tab-diff-1'], order: ['tab-edit', 'tab-diff-2'] }
        }
      ]
    })
    expect(receiverCache?.editorDrafts?.[diffKey]?.dirtyDraftContent).toBe('diff-v1')
    expect(receiverCache?.editorDrafts?.[editKey]?.dirtyDraftContent).toBe('edit-v1')

    // Closing the LAST unstaged Diff (tab-diff-2) emits editorDrafts.removed for diffKey while keeping editKey.
    shownLayout = {
      ...shownLayout,
      groups: [{ id: 'g-1', tabIds: ['tab-edit'] }],
      tabs: shownLayout.tabs.filter((t) => t.id !== 'tab-diff-2')
    }
    streamRef.listener!({
      type: 'records',
      epoch: 'ep-local',
      seq: 3,
      workspaces: [
        {
          key: WS,
          change: 'records',
          workspace: { worktreeId: WS, groups: shownLayout.groups },
          tabs: { removed: ['tab-diff-2'], order: ['tab-edit'] }
        }
      ]
    })
    const closeEvent = emitted.at(-1)
    const closeChange = closeEvent?.type === 'records' ? closeEvent.workspaces[0] : undefined
    expect(
      closeChange?.change === 'records' ? closeChange.editorDrafts?.removed : undefined
    ).toEqual([diffKey])
    expect(receiverCache?.editorDrafts?.[diffKey]).toBeUndefined()
    expect(receiverCache?.editorDrafts?.[editKey]?.dirtyDraftContent).toBe('edit-v1')

    // Reopening the unstaged Diff via records keeps receiver cache clean (no stale draft or handoffToken).
    const reopenedTab: Omit<PublishedTab, 'terminal'> = {
      id: 'tab-diff-3',
      kind: 'diff',
      entityId: `diff:unstaged:${PATH_X}:3`,
      executionHostId: LOCAL_EXECUTION_HOST_ID,
      createdAt: 4,
      customTitle: null,
      color: null,
      editorView: diffView
    }
    shownLayout = {
      ...shownLayout,
      groups: [{ id: 'g-1', tabIds: ['tab-edit', 'tab-diff-3'] }],
      tabs: [...shownLayout.tabs, reopenedTab]
    }
    streamRef.listener!({
      type: 'records',
      epoch: 'ep-local',
      seq: 4,
      workspaces: [
        {
          key: WS,
          change: 'records',
          workspace: { worktreeId: WS, groups: shownLayout.groups },
          tabs: { set: [reopenedTab], order: ['tab-edit', 'tab-diff-3'] }
        }
      ]
    })
    expect(receiverCache?.editorDrafts?.[diffKey]).toBeUndefined()
    expect(receiverCache?.editorDrafts?.[editKey]?.dirtyDraftContent).toBe('edit-v1')
    sub.unsubscribe()
  })
})
