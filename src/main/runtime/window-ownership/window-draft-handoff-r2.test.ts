// Real-path state-machine tests for WP3D r2 Group 1 (unconfirmed disconnect retention & cancelIfStuck).

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeHostStatusSnapshot } from '../../../shared/remote-runtime/host-status/runtime-host-status'
import { MAIN_WINDOW_KEY } from '../../../shared/window-ownership/window-claims'
import { wt } from '../../../shared/window-ownership/window-ownership.test-fixture'
import type {
  TabViewStateHandoffV1,
  TabViewStateSnapshotV1
} from '../../../shared/window-ownership/tab-view-state-handoff'
import type { OwnershipReleaseSettledNotice } from '../../../shared/window-ownership/window-ownership-contracts'
import { editorFileKey } from '../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { LayoutCommand } from '../../../shared/workspace-layout/workspace-layout-command-types'
import type { WorkspaceLayoutStreamFrame } from '../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import { pureClientDraftTabKey } from '../../../shared/workspace-session/pure-client-desktop-overlay'
import { RemoteServerLayoutManager } from '../workspace-layout/remote-server-layout-client'
import type { WorkspaceLayoutStream } from '../terminal/surface/workspace-layout-stream'
import { applyRemoteDesktopOverlayPatch } from '../workspace-layout/remote-server-overlay-drafts'
import type { RemoteServerLayoutTransport } from '../workspace-layout/remote-server-layout-types'
import { createBackendDraftHandoffBridge } from '../../window/ownership/desktop-window-ownership-draft-ipc'
import { WindowOwnershipService } from './window-ownership'
import { wireRuntimeDraftHandoff } from './window-draft-handoff-runtime'
import {
  ENV,
  FILE_OTHER,
  FILE_X,
  REMOTE_HOST,
  REMOTE_WS,
  WS_KEY,
  dirtyRemoteEntry,
  makePublished,
  makeStatus,
  remoteFoldScenario
} from './window-draft-handoff-r2.test-fixture'

function createRemoteReconnectHarness(opts?: {
  readonly currentLayout?: boolean
  readonly onApply?: (
    cmd: LayoutCommand,
    handlers: {
      emit: (frame: WorkspaceLayoutStreamFrame) => void
      closeStream: () => void
      setStatus: (s: RuntimeHostStatusSnapshot) => void
    }
  ) => ReturnType<RemoteServerLayoutTransport['applyLayout']>
  readonly onSubscribe?: (count: number) => void
}) {
  let currentStatus = makeStatus({ currentLayout: opts?.currentLayout })
  const statusListeners = new Set<(s: RuntimeHostStatusSnapshot) => void>()
  const streams: {
    emit: (frame: WorkspaceLayoutStreamFrame) => void
    close: () => void
  }[] = []
  let applyCalls = 0
  let subscribeCalls = 0
  const liveWindows = new Set<string>([MAIN_WINDOW_KEY, 'win-w'])
  const settledNotices: { windowKey: string; notice: OwnershipReleaseSettledNotice }[] = []
  const ptyMoves: { ptyId: string; to: string; heldLen: number }[] = []
  const deliveredViews: { windowKey: string; handoff: TabViewStateHandoffV1 }[] = []
  const docs = new Map<string, string>([
    [MAIN_WINDOW_KEY, '1:0'],
    ['win-w', '2:0']
  ])
  let stageDrafts: ((windowKey: string, transferId: string) => void) | null = null
  let releaseViews: ((windowKey: string) => TabViewStateSnapshotV1[]) | null = null

  const transport: RemoteServerLayoutTransport = {
    getStatus: (id) => (id === ENV ? currentStatus : null),
    getInitialStatuses: () => [currentStatus],
    onStatusChanged: (fn) => {
      statusListeners.add(fn)
      return () => statusListeners.delete(fn)
    },
    subscribeLayout: async (_envId, handlers) => {
      subscribeCalls += 1
      opts?.onSubscribe?.(subscribeCalls)
      const ctl = {
        emit: (frame: WorkspaceLayoutStreamFrame) =>
          handlers.onResponse({
            id: 'layout-stream',
            ok: true,
            result: frame,
            _meta: { runtimeId: currentStatus.status?.runtimeId ?? 'rt-1' }
          }),
        close: () => handlers.onClose()
      }
      streams.push(ctl)
      return { close: () => {} }
    },
    applyLayout: async (_envId, command) => {
      applyCalls += 1
      if (opts?.onApply) {
        return opts.onApply(command, {
          emit: (f) => streams.at(-1)?.emit(f),
          closeStream: () => streams.at(-1)?.close(),
          setStatus: (s) => {
            currentStatus = s
            statusListeners.forEach((fn) => fn(s))
          }
        })
      }
      return { ok: true, result: {} }
    }
  }

  let manager!: RemoteServerLayoutManager
  const service = new WindowOwnershipService({
    windows: {
      isLive: (k) => liveWindows.has(k),
      isReady: (k) => liveWindows.has(k),
      openWindow: (req) => {
        liveWindows.add(req.windowKey)
        docs.set(req.windowKey, `${docs.size + 1}:0`)
        return true
      },
      waitUntilReady: async () => true,
      destroyWindow: (k) => liveWindows.delete(k),
      closeWindow: (k) => liveWindows.delete(k),
      focusWindow: () => true,
      getDocumentGeneration: (k) => docs.get(k) ?? null,
      sendViewStateHandoff: (windowKey, handoff) => {
        deliveredViews.push({ windowKey, handoff })
      },
      requestRelease: async (windowKey, req) => {
        stageDrafts?.(windowKey, req.transferId)
        const views = releaseViews?.(windowKey)
        return {
          transferId: req.transferId,
          heldInput: { 'pty-1': [{ data: 'ls\n', inputKind: 'driving' }] },
          ...(views && views.length > 0 ? { views, sourceDoc: docs.get(windowKey) } : {})
        }
      },
      notifyReleaseAborted: () => {},
      notifyReleaseSettled: (windowKey, notice) => settledNotices.push({ windowKey, notice }),
      broadcastChanged: () => {},
      sendMoved: () => {},
      sendMoveFailed: () => {},
      getBounds: () => null,
      listRegisteredWindowKeys: () => [...liveWindows]
    },
    ptys: {
      movePtyToWindow: (ptyId, to, held) => {
        ptyMoves.push({ ptyId, to, heldLen: held?.length ?? 0 })
        return true
      },
      bindPtyToWindow: () => {},
      clearPtyHolder: () => {}
    },
    catalog: {
      getMembershipInput: () => ({
        rows: [wt(WS_KEY, 'repo', { hostId: REMOTE_HOST, instanceId: 'i1' })]
      }),
      getRestoreCatalogSnapshot: () => ({
        registeredProjects: new Set(),
        existingFolderWorkspaces: new Set()
      }),
      hasProject: () => true,
      findWorkspaceRow: () => ({ exists: true, isArchived: false }),
      getMainActiveWorkspace: () => null,
      getMainActiveRepoId: () => null
    }
  })

  manager = new RemoteServerLayoutManager((w, ws) => service.shareOf(w, ws))
  const detach = manager.attachTransport(transport)
  const localStream: Pick<
    WorkspaceLayoutStream,
    'setWindowHandoffDraftsReader' | 'noteWindowHandoffDraftAdopted'
  > = {
    setWindowHandoffDraftsReader: () => {},
    noteWindowHandoffDraftAdopted: () => {}
  }
  const editorDraftsPort = wireRuntimeDraftHandoff(
    { windowOwnership: service, remoteServerLayouts: manager },
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Only these local stream hooks are wired here. Remote frames use the real layout manager.
    localStream as WorkspaceLayoutStream,
    { getWorkspaceSession: () => undefined }
  )
  service.setPorts({
    layout: {
      publishOwnerChange: (wsList) => manager.publishOwnerChange(wsList),
      readWorkspace: (ws) => manager.readWorkspace(ws),
      hasLayoutPartition: (ws) => manager.hasLayoutPartition(ws),
      supportsEmptyGroups: (ws) => manager.supportsEmptyGroups(ws),
      applyInCommit: (ws, cmd, commit) => manager.applyInCommit(ws, cmd, commit),
      editorDrafts: editorDraftsPort
    }
  })

  const framesW: WorkspaceLayoutStreamFrame[] = []
  const framesMain: WorkspaceLayoutStreamFrame[] = []
  const subMain = manager.subscribeForWindow({
    environmentId: ENV,
    subscriptionId: 'sub-main',
    windowKey: MAIN_WINDOW_KEY,
    emit: (f) => framesMain.push(f)
  })
  let subW: { unsubscribe: () => void } | null = null
  const subscribeW = (windowKey: string) => {
    subW?.unsubscribe()
    subW = manager.subscribeForWindow({
      environmentId: ENV,
      subscriptionId: `sub-${windowKey}`,
      windowKey,
      emit: (f) => framesW.push(f)
    })
  }

  return {
    service,
    manager,
    streams,
    framesW,
    framesMain,
    settledNotices,
    ptyMoves,
    deliveredViews,
    liveWindows,
    docs,
    getApplyCalls: () => applyCalls,
    getSubscribeCalls: () => subscribeCalls,
    subscribeW,
    setStageDrafts: (fn: (windowKey: string, transferId: string) => void) => {
      stageDrafts = fn
    },
    setReleaseViews: (fn: (windowKey: string) => TabViewStateSnapshotV1[]) => {
      releaseViews = fn
    },
    setStatus: (s: RuntimeHostStatusSnapshot) => {
      currentStatus = s
      statusListeners.forEach((fn) => fn(s))
    },
    dispose: () => {
      subMain.unsubscribe()
      subW?.unsubscribe()
      detach()
      manager.dispose()
    }
  }
}

describe('WP3D r2 Group 1: unconfirmed disconnect retention, authoritative reconnect, and cancelIfStuck', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each(['success', 'direct-veto', 'lost-veto'])(
    'settles three remote views after %s',
    async (mode) => {
      const { initial, groups, onApply, snapshot } = remoteFoldScenario()
      let target = ''
      const h = createRemoteReconnectHarness({
        currentLayout: true,
        onApply: async (cmd, handlers) => {
          const reply = await onApply(cmd, {
            emit: (frame) => {
              if (mode !== 'success') {
                h.liveWindows.delete(target)
              }
              handlers.emit(frame)
            }
          })
          return mode === 'lost-veto' ? null : reply
        }
      })
      try {
        await Promise.resolve()
        h.streams.at(-1)!.emit({
          type: 'snapshot',
          epoch: 'ep-1',
          seq: 1,
          workspaces: [{ key: WS_KEY, layout: initial }]
        })
        const claim = await h.service.groups.claimGroup(
          { kind: 'group', hostId: REMOTE_HOST, workspaceKey: WS_KEY, groupId: 'g-2' },
          'new-window',
          { cause: 'user' }
        )
        if (!claim.ok) {
          throw new Error(claim.code)
        }
        target = claim.windowKey
        h.subscribeW(target)
        h.framesW.length = 0
        h.framesMain.length = 0
        const ids = ['tab-x', 'copy-1', 'copy-2']
        h.setStageDrafts((windowKey, transferId) => {
          expect(
            h.service.draftHandoff.acceptReleaseDrafts(windowKey, {
              transferId,
              entries: [{ ...dirtyRemoteEntry('remote-three'), tabIds: ids }]
            })
          ).toEqual({ ok: true })
        })
        h.setReleaseViews(() =>
          ids.map((tabId, i) => ({
            ref: {
              display: REMOTE_WS,
              tabId,
              entityId: FILE_X,
              kind: 'code',
              contentKey: `edit:${FILE_X}`
            },
            mode: 'edit',
            anchor: { kind: 'code', firstVisibleLine: 83 + i, firstVisibleDeltaTop: 0 }
          }))
        )
        const moved = await h.service.groups.moveTabs(
          {
            hostId: REMOTE_HOST,
            workspaceKey: WS_KEY,
            tabIds: ['tab-x'],
            target: { windowKey: claim.windowKey }
          },
          { cause: 'user' }
        )
        expect(groups()).toMatchObject([
          { id: 'g-1', tabOrder: ['tab-keep'] },
          { id: 'g-2', tabOrder: ['tab-w', 'tab-x'] }
        ])
        expect(h.getApplyCalls()).toBe(1)
        if (mode !== 'success') {
          expect(moved).toMatchObject({ ok: false, unconfirmed: true })
          expect(h.settledNotices.at(-1)?.notice.outcome).toBe('unconfirmed')
          expect(h.deliveredViews).toEqual([])
          expect(h.framesW).toEqual([])
          expect(h.service.draftHandoff.hasUncertainDraft(ENV, WS_KEY, FILE_X, 'edit')).toBe(true)
          if (mode === 'lost-veto') {
            h.streams.at(-1)!.emit(snapshot())
          }
          expect(h.deliveredViews).toEqual([])
          expect(h.framesW.some((frame) => JSON.stringify(frame).includes('tab-x'))).toBe(false)
          await h.service.handleWindowUnregistered(target)
          expect(h.service.groups.ownerOfTab(REMOTE_WS, 'tab-x')).toBe(MAIN_WINDOW_KEY)
          expect(
            h.manager.partitions.drafts
              .readWindowForWorkspace(ENV, MAIN_WINDOW_KEY, WS_KEY)
              ?.get(pureClientDraftTabKey(WS_KEY, FILE_X, 'edit'))?.dirtyDraftContent
          ).toBe('remote-three')
          const first = h.framesMain.find((frame) => JSON.stringify(frame).includes('tab-x'))
          expect(JSON.stringify(first)).toContain('remote-three')
          expect(h.service.draftHandoff.hasUncertainDraft(ENV, WS_KEY, FILE_X, 'edit')).toBe(false)
          expect(h.getApplyCalls()).toBe(1)
          return
        }
        expect(moved.ok).toBe(true)
        expect(h.service.groups.ownerOfTab(REMOTE_WS, 'tab-x')).toBe(claim.windowKey)
        const settled = h.settledNotices.at(-1)!
        expect(settled.windowKey).toBe(MAIN_WINDOW_KEY)
        expect(settled.notice.outcome).toBe('committed')
        expect(settled.notice.unmovedTabIds).toBeUndefined()
        expect(new Set(settled.notice.movedTabIds)).toEqual(new Set(ids))
        const drafts = h.manager.partitions.drafts.readWindowForWorkspace(
          ENV,
          claim.windowKey,
          WS_KEY
        )
        expect(drafts?.get(pureClientDraftTabKey(WS_KEY, FILE_X, 'edit'))?.dirtyDraftContent).toBe(
          'remote-three'
        )
        expect(h.deliveredViews).toMatchObject([
          {
            windowKey: claim.windowKey,
            handoff: { entries: [{ ref: { tabId: 'tab-x' }, anchor: { firstVisibleLine: 83 } }] }
          }
        ])
      } finally {
        h.dispose()
      }
    }
  )

  it('retains uncertain draft on dropped reply + disconnect, blocks stale removes, and delivers draft to W before fanout on same-host reconnect', async () => {
    const h = createRemoteReconnectHarness({
      onApply: async (_cmd, { closeStream, setStatus }) => {
        // Server committed moveTabs, dropped reply, and disconnected before any frame arrived.
        setStatus(makeStatus({ transport: 'disconnected' }))
        closeStream()
        return null
      }
    })
    try {
      await Promise.resolve()
      h.streams.at(-1)!.emit({
        type: 'snapshot',
        epoch: 'ep-1',
        seq: 1,
        workspaces: [{ key: WS_KEY, layout: makePublished(['tab-keep', 'tab-x'], ['tab-w']) }]
      })
      // Claim g-2 for child window W so W owns g-2 before Main drags tab-x into g-2.
      const claimW = await h.service.groups.claimGroup(
        { kind: 'group', hostId: REMOTE_HOST, workspaceKey: WS_KEY, groupId: 'g-2' },
        'new-window',
        { cause: 'user' }
      )
      expect(claimW.ok).toBe(true)
      const winW = claimW.ok ? claimW.windowKey : ''
      h.subscribeW(winW)
      h.service.bindPty('pty-1', REMOTE_WS, 'tab-x')

      // Seed Main's overlay bucket and stage dirty draft during release.
      const tabKey = pureClientDraftTabKey(WS_KEY, FILE_X, 'edit')
      h.manager.partitions.applyDesktopOverlayPatch(ENV, MAIN_WINDOW_KEY, {
        draftsSet: {
          [tabKey]: {
            filePath: FILE_X,
            relativePath: 'doc.ts',
            worktreeId: WS_KEY,
            language: 'ts',
            runtimeEnvironmentId: ENV,
            dirtyDraftContent: 'X1-final',
            lastKnownDiskSignature: 'sig-1'
          }
        }
      })
      h.setStageDrafts((windowKey, transferId) => {
        expect(
          h.service.draftHandoff.acceptReleaseDrafts(windowKey, {
            transferId,
            entries: [dirtyRemoteEntry('X1-final')]
          })
        ).toEqual({ ok: true })
      })
      h.setReleaseViews(() => [
        {
          ref: {
            display: REMOTE_WS,
            tabId: 'tab-x',
            entityId: FILE_X,
            kind: 'code',
            contentKey: `edit:${FILE_X}`
          },
          mode: 'edit',
          diffStyle: 'side-by-side',
          anchor: { kind: 'code', firstVisibleLine: 459, firstVisibleDeltaTop: -4 }
        }
      ])

      const moveRes = await h.service.groups.moveTabs(
        {
          hostId: REMOTE_HOST,
          workspaceKey: WS_KEY,
          tabIds: ['tab-x'],
          target: { windowKey: winW }
        },
        { cause: 'user' }
      )
      expect(moveRes.ok).toBe(false)
      expect(h.settledNotices.at(-1)).toMatchObject({
        windowKey: MAIN_WINDOW_KEY,
        notice: { outcome: 'unconfirmed' }
      })
      // PTY held input returned to current owner (not dropped).
      expect(
        h.ptyMoves.some((m) => m.ptyId === 'pty-1' && m.to === MAIN_WINDOW_KEY && m.heldLen === 1)
      ).toBe(true)
      // Draft is retained in uncertain store while disconnected.
      expect(h.service.draftHandoff.listUncertainDrafts()).toHaveLength(1)
      expect(h.service.draftHandoff.hasUncertainDraft(ENV, WS_KEY, FILE_X, 'edit')).toBe(true)
      // View state must NOT be delivered while transfer outcome is unconfirmed.
      expect(h.deliveredViews).toHaveLength(0)

      // Stale remove/set from source A while uncertain is blocked and reported deferred.
      let deferredRemove = false
      applyRemoteDesktopOverlayPatch(
        h.manager,
        ENV,
        MAIN_WINDOW_KEY,
        { draftsRemove: [tabKey] },
        () => {
          deferredRemove = true
        }
      )
      expect(deferredRemove).toBe(true)
      expect(
        h.manager.partitions.drafts
          .readWindowForWorkspace(ENV, MAIN_WINDOW_KEY, WS_KEY)
          ?.get(tabKey)?.dirtyDraftContent
      ).toBe('X1-final')

      // Same trusted host reconnects and delivers authoritative snapshot showing tab-x in W's g-2.
      h.framesW.length = 0
      h.setStatus(makeStatus({ transport: 'ready' }))
      await Promise.resolve()
      h.streams.at(-1)!.emit({
        type: 'snapshot',
        epoch: 'ep-2',
        seq: 1,
        workspaces: [{ key: WS_KEY, layout: makePublished(['tab-keep'], ['tab-w', 'tab-x']) }]
      })

      // W's reconnected snapshot ALREADY carries X1-final + fresh handoffToken before fanout!
      expect(h.service.draftHandoff.listUncertainDrafts()).toHaveLength(0)
      const snapW = h.framesW.find((f) => f.type === 'snapshot')
      expect(snapW?.type).toBe('snapshot')
      const wsW =
        snapW?.type === 'snapshot' ? snapW.workspaces.find((w) => w.key === WS_KEY) : undefined
      const delivered = wsW?.layout.editorDrafts?.[editorFileKey({ filePath: FILE_X })]
      expect(delivered?.dirtyDraftContent).toBe('X1-final')
      expect(delivered?.handoffToken).toBeTruthy()
      expect(
        h.manager.partitions.drafts.readWindowForWorkspace(ENV, winW, WS_KEY)?.get(tabKey)
          ?.dirtyDraftContent
      ).toBe('X1-final')
      // Reconnected authoritative layout proves tab-x moved to W -> view state & explicit diffStyle delivered once!
      expect(h.deliveredViews).toHaveLength(1)
      expect(h.deliveredViews[0]!.windowKey).toBe(winW)
      const deliveredEntry = h.deliveredViews[0]!.handoff.entries[0]!
      expect(deliveredEntry.ref.tabId).toBe('tab-x')
      expect(deliveredEntry.diffStyle).toBe('side-by-side')
      expect(
        deliveredEntry.anchor?.kind === 'code' ? deliveredEntry.anchor.firstVisibleLine : undefined
      ).toBe(459)
    } finally {
      h.dispose()
    }
  })

  it('refreshes live snapshot once after registering unconfirmed release so unmoved same-epoch draft recovers without blind resend', async () => {
    vi.useFakeTimers()
    let uncertainAtRefresh = -1
    let h!: ReturnType<typeof createRemoteReconnectHarness>
    h = createRemoteReconnectHarness({
      onApply: async () => null,
      onSubscribe: (count) => {
        if (count === 2) {
          uncertainAtRefresh = h.service.draftHandoff.listUncertainDrafts().length
        }
      }
    })
    try {
      await Promise.resolve()
      h.streams.at(-1)!.emit({
        type: 'snapshot',
        epoch: 'ep-1',
        seq: 1,
        workspaces: [{ key: WS_KEY, layout: makePublished(['tab-keep', 'tab-x'], ['tab-w']) }]
      })
      const claimW = await h.service.groups.claimGroup(
        { kind: 'group', hostId: REMOTE_HOST, workspaceKey: WS_KEY, groupId: 'g-2' },
        'new-window',
        { cause: 'user' }
      )
      expect(claimW.ok).toBe(true)
      const winW = claimW.ok ? claimW.windowKey : ''
      h.subscribeW(winW)
      h.setStageDrafts((windowKey, transferId) => {
        h.service.draftHandoff.acceptReleaseDrafts(windowKey, {
          transferId,
          entries: [dirtyRemoteEntry('X1-unmoved')]
        })
      })
      const movePromise = h.service.groups.moveTabs(
        {
          hostId: REMOTE_HOST,
          workspaceKey: WS_KEY,
          tabIds: ['tab-x'],
          target: { windowKey: winW }
        },
        { cause: 'user' }
      )
      await vi.advanceTimersByTimeAsync(1_600)
      const moveRes = await movePromise
      expect(moveRes.ok).toBe(false)
      // Registered BEFORE the one-shot snapshot refresh; applyLayout was never blindly resent.
      expect(h.getApplyCalls()).toBe(1)
      expect(h.getSubscribeCalls()).toBe(2)
      expect(uncertainAtRefresh).toBe(1)
      expect(h.service.draftHandoff.hasUncertainDraft(ENV, WS_KEY, FILE_X, 'edit')).toBe(true)

      // Same-epoch snapshot proves tab-x stayed unmoved in g-1 -> clears uncertain & restores source draft.
      h.streams.at(-1)!.emit({
        type: 'snapshot',
        epoch: 'ep-1',
        seq: 1,
        workspaces: [{ key: WS_KEY, layout: makePublished(['tab-keep', 'tab-x'], ['tab-w']) }]
      })
      expect(h.service.draftHandoff.listUncertainDrafts()).toHaveLength(0)
      expect(h.service.draftHandoff.hasUncertainDraft(ENV, WS_KEY, FILE_X, 'edit')).toBe(false)
      const tabKey = pureClientDraftTabKey(WS_KEY, FILE_X, 'edit')
      expect(
        h.manager.partitions.drafts
          .readWindowForWorkspace(ENV, MAIN_WINDOW_KEY, WS_KEY)
          ?.get(tabKey)?.dirtyDraftContent
      ).toBe('X1-unmoved')

      // Subsequent writes on FILE_X are no longer blocked.
      let deferredAfterRecover = false
      applyRemoteDesktopOverlayPatch(
        h.manager,
        ENV,
        MAIN_WINDOW_KEY,
        {
          draftsSet: {
            [tabKey]: {
              filePath: FILE_X,
              relativePath: 'doc.ts',
              worktreeId: WS_KEY,
              language: 'ts',
              runtimeEnvironmentId: ENV,
              dirtyDraftContent: 'X2-after-recover'
            }
          }
        },
        () => {
          deferredAfterRecover = true
        }
      )
      expect(deferredAfterRecover).toBe(false)
      expect(
        h.manager.partitions.drafts
          .readWindowForWorkspace(ENV, MAIN_WINDOW_KEY, WS_KEY)
          ?.get(tabKey)?.dirtyDraftContent
      ).toBe('X2-after-recover')
    } finally {
      h.dispose()
    }
  })

  it('moves identity-changed draft to verification-only retention without blocking new-host writes, discards, or unrelated files', async () => {
    const h = createRemoteReconnectHarness({
      onApply: async (_cmd, { closeStream, setStatus }) => {
        setStatus(makeStatus({ transport: 'disconnected' }))
        closeStream()
        return null
      }
    })
    try {
      await Promise.resolve()
      h.streams.at(-1)!.emit({
        type: 'snapshot',
        epoch: 'ep-1',
        seq: 1,
        workspaces: [{ key: WS_KEY, layout: makePublished(['tab-keep', 'tab-x'], ['tab-w']) }]
      })
      const claimW = await h.service.groups.claimGroup(
        { kind: 'group', hostId: REMOTE_HOST, workspaceKey: WS_KEY, groupId: 'g-2' },
        'new-window',
        { cause: 'user' }
      )
      expect(claimW.ok).toBe(true)
      const winW = claimW.ok ? claimW.windowKey : ''
      h.subscribeW(winW)
      h.setStageDrafts((windowKey, transferId) => {
        h.service.draftHandoff.acceptReleaseDrafts(windowKey, {
          transferId,
          entries: [dirtyRemoteEntry('X1-keep')]
        })
      })
      await h.service.groups.moveTabs(
        {
          hostId: REMOTE_HOST,
          workspaceKey: WS_KEY,
          tabIds: ['tab-x'],
          target: { windowKey: winW }
        },
        { cause: 'user' }
      )
      expect(h.service.draftHandoff.listUncertainDrafts()).toHaveLength(1)

      // Pairing identity changes (runtimeId rt-2 / pairingRevision 2) -> refuse delivery to W & move to verification-only store.
      h.framesW.length = 0
      h.setStatus(makeStatus({ runtimeId: 'rt-2', pairingRevision: 2, transport: 'ready' }))
      await Promise.resolve()
      h.streams.at(-1)!.emit({
        type: 'snapshot',
        epoch: 'ep-new-host',
        seq: 1,
        workspaces: [{ key: WS_KEY, layout: makePublished(['tab-keep'], ['tab-w', 'tab-x']) }]
      })
      const snapW = h.framesW.find((f) => f.type === 'snapshot')
      const wsW =
        snapW?.type === 'snapshot' ? snapW.workspaces.find((w) => w.key === WS_KEY) : undefined
      expect(wsW?.layout.editorDrafts?.[editorFileKey({ filePath: FILE_X })]).toBeUndefined()
      const held = h.service.draftHandoff.listVerificationDrafts()
      expect(held).toHaveLength(1)
      expect(held[0]?.heldForVerification).toBe(true)
      expect(held[0]?.dirtyDraftContent).toBe('X1-keep')
      // Verification-only copy must NOT block writes/saves/discards by the current legitimate owner.
      expect(h.service.draftHandoff.hasUncertainDraft(ENV, WS_KEY, FILE_X, 'edit')).toBe(false)

      const tabKey = pureClientDraftTabKey(WS_KEY, FILE_X, 'edit')
      const otherKey = pureClientDraftTabKey(WS_KEY, FILE_OTHER, 'edit')
      let deferredNewHost = false
      applyRemoteDesktopOverlayPatch(
        h.manager,
        ENV,
        winW,
        {
          draftsSet: {
            [tabKey]: {
              filePath: FILE_X,
              relativePath: 'doc.ts',
              worktreeId: WS_KEY,
              language: 'ts',
              runtimeEnvironmentId: ENV,
              dirtyDraftContent: 'X2-new-host'
            }
          }
        },
        () => {
          deferredNewHost = true
        }
      )
      applyRemoteDesktopOverlayPatch(
        h.manager,
        ENV,
        MAIN_WINDOW_KEY,
        {
          draftsSet: {
            [otherKey]: {
              filePath: FILE_OTHER,
              relativePath: 'other.ts',
              worktreeId: WS_KEY,
              language: 'ts',
              runtimeEnvironmentId: ENV,
              dirtyDraftContent: 'other-new'
            }
          }
        },
        () => {
          deferredNewHost = true
        }
      )
      expect(deferredNewHost).toBe(false)
      expect(
        h.manager.partitions.drafts.readWindowForWorkspace(ENV, winW, WS_KEY)?.get(tabKey)
          ?.dirtyDraftContent
      ).toBe('X2-new-host')
      expect(
        h.manager.partitions.drafts
          .readWindowForWorkspace(ENV, MAIN_WINDOW_KEY, WS_KEY)
          ?.get(otherKey)?.dirtyDraftContent
      ).toBe('other-new')

      // Discard/save by new host owner succeeds and is never overwritten by the superseded verification copy.
      applyRemoteDesktopOverlayPatch(h.manager, ENV, winW, { draftsRemove: [tabKey] }, () => {
        deferredNewHost = true
      })
      expect(deferredNewHost).toBe(false)
      expect(
        h.manager.partitions.drafts.readWindowForWorkspace(ENV, winW, WS_KEY)?.get(tabKey)
      ).toBeUndefined()
      // Explicit manual verification dismissal clears the retained copy.
      expect(
        h.service.draftHandoff.dismissVerificationDraft(held[0]!.transferId, held[0]!.resourceKey)
      ).toBe(true)
      expect(h.service.draftHandoff.listVerificationDrafts()).toHaveLength(0)
    } finally {
      h.dispose()
    }
  })

  it('reconciles remote already-moved draft when cancelIfStuck invalidates transferId before reply, and rejects transient standalone backend query errors', async () => {
    let capturedTx = ''
    let h!: ReturnType<typeof createRemoteReconnectHarness>
    h = createRemoteReconnectHarness({
      onApply: async (_cmd, { emit }) => {
        // Simulate ~52s cancelIfStuck firing while server ALREADY committed moveTabs into W's g-2.
        expect(
          h.service.draftHandoff.queryOrCancelRelease(MAIN_WINDOW_KEY, capturedTx, true)
        ).toEqual({
          status: 'unconfirmed'
        })
        emit({
          type: 'records',
          epoch: 'ep-1',
          seq: 2,
          workspaces: [
            {
              key: WS_KEY,
              change: 'layout',
              layout: makePublished(['tab-keep'], ['tab-w', 'tab-x'])
            }
          ]
        })
        return { ok: true, result: {}, frameSeq: 2 }
      }
    })
    try {
      await Promise.resolve()
      h.streams.at(-1)!.emit({
        type: 'snapshot',
        epoch: 'ep-1',
        seq: 1,
        workspaces: [{ key: WS_KEY, layout: makePublished(['tab-keep', 'tab-x'], ['tab-w']) }]
      })
      const claimW = await h.service.groups.claimGroup(
        { kind: 'group', hostId: REMOTE_HOST, workspaceKey: WS_KEY, groupId: 'g-2' },
        'new-window',
        { cause: 'user' }
      )
      expect(claimW.ok).toBe(true)
      const winW = claimW.ok ? claimW.windowKey : ''
      h.subscribeW(winW)
      h.setStageDrafts((windowKey, transferId) => {
        capturedTx = transferId
        h.service.draftHandoff.acceptReleaseDrafts(windowKey, {
          transferId,
          entries: [dirtyRemoteEntry('X1-stuck-moved')]
        })
      })
      h.framesW.length = 0
      const res = await h.service.groups.moveTabs(
        {
          hostId: REMOTE_HOST,
          workspaceKey: WS_KEY,
          tabIds: ['tab-x'],
          target: { windowKey: winW }
        },
        { cause: 'user' }
      )
      // Late commit was vetoed (release_invalidated), yet remote reconciliation promoted retained draft to W before fanout!
      expect(res.ok).toBe(false)
      expect(h.service.draftHandoff.listUncertainDrafts()).toHaveLength(0)
      const deliveredToW = h.framesW.some((f) => {
        if (f.type !== 'records') {
          return false
        }
        const ws = f.workspaces.find((entry) => entry.key === WS_KEY)
        return (
          ws?.change === 'layout' &&
          ws.layout.editorDrafts?.[editorFileKey({ filePath: FILE_X })]?.dirtyDraftContent ===
            'X1-stuck-moved'
        )
      })
      expect(deliveredToW).toBe(true)

      // Standalone backend bridge rejects transient query failure when !cancelIfStuck and settles unconfirmed on cancelIfStuck.
      const bridge = createBackendDraftHandoffBridge(
        async () => {
          throw new Error('transient backend disconnect')
        },
        () => false
      )
      await expect(bridge.queryOrCancelRelease!(MAIN_WINDOW_KEY, 'tx-1', false)).rejects.toThrow(
        'transient backend disconnect'
      )
      await expect(bridge.queryOrCancelRelease!(MAIN_WINDOW_KEY, 'tx-1', true)).resolves.toEqual({
        status: 'unconfirmed'
      })
    } finally {
      h.dispose()
    }
  })
})
