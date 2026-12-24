import { describe, expect, it, vi } from 'vitest'
import { toRuntimeExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { RuntimeHostStatusSnapshot } from '../../../shared/remote-runtime/host-status/runtime-host-status'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import type { WorkspaceShare } from '../../../shared/window-ownership/window-group-claims'
import {
  LAYOUT_INTENTS_RUNTIME_CAPABILITY,
  LAYOUT_REMOTE_CLIENT_CAPABILITY
} from '../../../shared/workspace-layout/published-layout/layout-intents-capability'
import { editorFileKey } from '../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { PublishedWorkspaceLayout } from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import type { WorkspaceLayoutStreamFrame } from '../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import { pureClientDraftTabKey } from '../../../shared/workspace-session/pure-client-desktop-overlay'
import { isUnconfirmedApplyReply } from '../window-ownership/window-group-commit'
import { applyRemoteOwnershipCommand } from './remote-server-layout-ownership-port'
import type { RemoteServerLayoutTransport } from './remote-server-layout-types'
import { RemoteServerUpstreamSession } from './remote-server-upstream-session'

const ENV = 'env-reconcile-1'
const HOST = toRuntimeExecutionHostId(ENV)
const WS_KEY = 'repo::/srv/wt'
const WS_ID: WorkspaceIdentity = workspaceIdentityOf(HOST, WS_KEY)
const FILE_PATH = '/srv/wt/doc.ts'

function makeStatus(
  transport: RuntimeHostStatusSnapshot['transport'] = 'ready'
): RuntimeHostStatusSnapshot {
  return {
    environmentId: ENV,
    pairingRevision: 1,
    sequence: 1,
    checkedAt: 1,
    verification: 'verified',
    transport,
    status: {
      runtimeId: 'rt-1',
      rendererGraphEpoch: 0,
      graphStatus: 'ready',
      authoritativeWindowId: null,
      liveTabCount: 0,
      liveLeafCount: 0,
      capabilities: [LAYOUT_INTENTS_RUNTIME_CAPABILITY, LAYOUT_REMOTE_CLIENT_CAPABILITY]
    }
  }
}

function makeLayout(g1Tabs: string[], g2Tabs: string[]): PublishedWorkspaceLayout {
  return {
    worktreeId: WS_KEY,
    groups: [
      { id: 'g-1', tabIds: g1Tabs },
      { id: 'g-2', tabIds: g2Tabs }
    ],
    tabs: [
      {
        id: 'tab-keep',
        kind: 'terminal',
        entityId: 'term-1',
        executionHostId: 'local',
        createdAt: 1,
        customTitle: null,
        color: null,
        terminal: { root: null, panes: [] }
      },
      {
        id: 'tab-dirty',
        kind: 'editor',
        entityId: FILE_PATH,
        executionHostId: 'local',
        createdAt: 2,
        customTitle: null,
        color: null
      }
    ],
    editorFiles: [{ filePath: FILE_PATH, relativePath: 'doc.ts', language: 'ts' }],
    browserTabs: []
  }
}

describe('applyRemoteOwnershipCommand uncertain-reply reconciliation (WP3D r1 Item 7)', () => {
  it('reconciles a lost applyLayout reply against the arrived authoritative frame before releasing fanout hold and delivers draft to target', async () => {
    let draftOwner = MAIN_WINDOW_KEY
    const shares: Record<string, WorkspaceShare> = {
      [MAIN_WINDOW_KEY]: { kind: 'groups', groupIds: new Set(['g-1']) },
      'win-b': { kind: 'groups', groupIds: new Set(['g-2']) }
    }
    let applyCalls = 0
    let emitUpstream!: (frame: WorkspaceLayoutStreamFrame) => void

    const transport: RemoteServerLayoutTransport = {
      getInitialStatuses: () => [makeStatus('ready')],
      getStatus: () => makeStatus('ready'),
      onStatusChanged: () => () => {},
      subscribeLayout: async (_envId, handlers) => {
        emitUpstream = (frame) =>
          handlers.onResponse({
            id: 'sub-1',
            ok: true,
            result: frame,
            _meta: { runtimeId: 'rt-1' }
          })
        return { close: () => {} }
      },
      applyLayout: async () => {
        applyCalls += 1
        // Server commits moveTabs and broadcasts authoritative frame, then RPC reply drops.
        emitUpstream({
          type: 'records',
          epoch: 'ep-1',
          seq: 2,
          workspaces: [
            { key: WS_KEY, change: 'layout', layout: makeLayout(['tab-keep'], ['tab-dirty']) }
          ]
        })
        throw new Error('reply lost over socket')
      }
    }

    const session = new RemoteServerUpstreamSession(ENV, 1, '1:rt-1', {
      isActive: () => true,
      getTransport: () => transport,
      shareForWindow: (win) => shares[win] ?? { kind: 'none' },
      logFailure: () => {},
      onCommitted: () => {},
      onRefused: () => {},
      readWindowEditorDrafts: (win, ws) =>
        win === draftOwner && ws === WS_KEY
          ? new Map([
              [
                pureClientDraftTabKey(WS_KEY, FILE_PATH, 'edit'),
                { dirtyDraftContent: 'survives-lost-reply', handoffToken: 'tok-reconcile' }
              ]
            ])
          : undefined
    })
    session.ensureUpstream()
    await Promise.resolve()
    emitUpstream({
      type: 'snapshot',
      epoch: 'ep-1',
      seq: 1,
      workspaces: [{ key: WS_KEY, layout: makeLayout(['tab-keep', 'tab-dirty'], []) }]
    })

    const framesB: WorkspaceLayoutStreamFrame[] = []
    const subB = session.fanout.subscribe({
      subscriptionId: 'sub-b',
      windowKey: 'win-b',
      emit: (f) => framesB.push(f)
    })
    expect(framesB).toHaveLength(1)

    const commit = vi.fn(() => {
      draftOwner = 'win-b'
      return true
    })
    const reply = await applyRemoteOwnershipCommand(
      session,
      transport,
      WS_ID,
      {
        type: 'moveTabs',
        workspace: WS_KEY,
        moves: [{ tabId: 'tab-dirty', index: 0 }],
        toGroupId: 'g-2'
      },
      commit
    )

    expect(applyCalls).toBe(1)
    expect(reply.ok).toBe(true)
    expect(commit).toHaveBeenCalledTimes(1)
    const lastB = framesB.at(-1)
    const wsDelta = lastB?.type === 'records' ? lastB.workspaces[0] : undefined
    expect(wsDelta?.change).toBe('layout')
    expect(
      wsDelta?.change === 'layout'
        ? wsDelta.layout.editorDrafts?.[editorFileKey({ filePath: FILE_PATH })]
        : undefined
    ).toEqual({ dirtyDraftContent: 'survives-lost-reply', handoffToken: 'tok-reconcile' })

    subB.unsubscribe()
    session.teardown()
  })

  it('returns unconfirmed without committing, resending, or releasing unverified fanout when reply drops and host disconnects', async () => {
    let connected = true
    let applyCalls = 0
    let emitUpstream!: (frame: WorkspaceLayoutStreamFrame) => void
    const transport: RemoteServerLayoutTransport = {
      getInitialStatuses: () => [makeStatus(connected ? 'ready' : 'disconnected')],
      getStatus: () => makeStatus(connected ? 'ready' : 'disconnected'),
      onStatusChanged: () => () => {},
      subscribeLayout: async (_envId, handlers) => {
        emitUpstream = (frame) =>
          handlers.onResponse({
            id: 'sub-1',
            ok: true,
            result: frame,
            _meta: { runtimeId: 'rt-1' }
          })
        return { close: () => {} }
      },
      applyLayout: async () => {
        applyCalls += 1
        connected = false
        return null
      }
    }
    const session = new RemoteServerUpstreamSession(ENV, 1, '1:rt-1', {
      isActive: () => true,
      getTransport: () => transport,
      shareForWindow: () => ({ kind: 'all' }),
      logFailure: () => {},
      onCommitted: () => {},
      onRefused: () => {}
    })
    session.ensureUpstream()
    await Promise.resolve()
    emitUpstream({
      type: 'snapshot',
      epoch: 'ep-1',
      seq: 1,
      workspaces: [{ key: WS_KEY, layout: makeLayout(['tab-keep', 'tab-dirty'], []) }]
    })

    const commit = vi.fn(() => true)
    const reply = await applyRemoteOwnershipCommand(
      session,
      transport,
      WS_ID,
      {
        type: 'moveTabs',
        workspace: WS_KEY,
        moves: [{ tabId: 'tab-dirty', index: 0 }],
        toGroupId: 'g-2'
      },
      commit
    )

    expect(applyCalls).toBe(1)
    expect(commit).not.toHaveBeenCalled()
    expect(reply).toEqual({ ok: false, code: 'group_set_changed' })
    expect(isUnconfirmedApplyReply(reply)).toBe(true)
    session.teardown()
  })
})
