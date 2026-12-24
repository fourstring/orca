import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setWindowOwnershipSnapshot } from '@/lib/workspace/ownership/window-ownership-client'
import * as runtimeRpcCall from '@/runtime/rpc/calls/runtime-rpc-call'
import { toRuntimeExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { LayoutApplyReply } from '../../../../../shared/workspace-layout/workspace-layout-command-types'
import { ownedEditorFileId } from '../../../../../shared/workspace-session/workspace-session-pane-ownership'
import {
  _resetLayoutFramePositionForTests,
  beginLayoutFramePositions,
  noteLayoutFramePosition
} from '../frames/layout-frame-position'
import { isDrawnTabHeld } from '../intents/layout-owner-drawn-tab-holds'
import { provideServerLayoutApplyRoutes } from '../server/server-layout-apply-routes'
import { recordLayoutApply, sendLayoutApply } from './layout-apply-send'

type Reply = (value: unknown) => void

describe('a drawn layout change waiting on main', () => {
  let answer: Reply | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    answer = null
    vi.stubGlobal('window', {
      api: {
        runtime: {
          call: () =>
            new Promise((resolve) => {
              answer = resolve
            })
        }
      }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  // Main can be minutes behind on queued commands; its older frames must not drop the drawn tab meanwhile.
  it('stays held until main replies, however long that takes', async () => {
    const state = { repos: [], worktreesByRepo: {}, detectedWorktreesByRepo: {} }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a local workspace needs no route state.
    recordLayoutApply(state as never, 'wt-1', {
      type: 'closeTabs',
      tabIds: ['tab-1']
    })
    expect(isDrawnTabHeld('wt-1', 'tab-1')).toBe(true)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(isDrawnTabHeld('wt-1', 'tab-1')).toBe(true)

    answer!({ id: 'layout-apply', ok: true, result: { ok: true, result: {} } })
    await vi.advanceTimersByTimeAsync(0)
    expect(isDrawnTabHeld('wt-1', 'tab-1')).toBe(false)
  })
})

describe('paired split-ownership commands routed via desktop main', () => {
  const ENV = 'env-remote-1'
  const WS = 'repo::/ws-a'
  const SERVER_STAMP = {
    environmentId: ENV,
    pairingRevision: 3,
    runtimeId: 'rt-1',
    epoch: 'ep-7'
  }
  const DESKTOP_SHORT = ownedEditorFileId('/ws-a/g2-short.ts', WS, ENV)
  const DESKTOP_KEEP = ownedEditorFileId('/ws-a/g2-keep.ts', WS, ENV)
  const cleanups: (() => void)[] = []

  const mirroredState = {
    worktreesByRepo: {
      repo: [
        {
          id: WS,
          repoId: 'repo',
          hostId: toRuntimeExecutionHostId(ENV),
          runtimeOwnerEnvironmentId: ENV
        }
      ]
    },
    runtimeEnvironments: [{ id: ENV }]
  }

  beforeEach(() => {
    vi.useFakeTimers()
    _resetLayoutFramePositionForTests()
  })

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} })
    _resetLayoutFramePositionForTests()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  function registerPairedRoute(options?: {
    readonly editorServer?: typeof SERVER_STAMP
    readonly redraw?: () => void
  }): void {
    const forward: Record<string, string> = {
      [DESKTOP_SHORT]: '/ws-a/g2-short.ts',
      [DESKTOP_KEEP]: '/ws-a/g2-keep.ts'
    }
    const reverse = Object.fromEntries(Object.entries(forward).map(([k, v]) => [v, k]))
    cleanups.push(
      provideServerLayoutApplyRoutes(ENV, (worktreeId) =>
        worktreeId === WS
          ? {
              environmentId: ENV,
              holdsEmptyGroups: true,
              editorServer: options?.editorServer,
              serverTabId: (id) => forward[id] ?? null,
              desktopTabId: (id) => reverse[id] ?? id,
              redraw: options?.redraw ?? (() => {})
            }
          : null
      )
    )
  }

  it('passes desktopServer to local layout.apply for split/move commands, settles on server frameSeq, and keeps direct server calls clean', async () => {
    const redraw = vi.fn()
    registerPairedRoute({ editorServer: SERVER_STAMP, redraw })
    setWindowOwnershipSnapshot({
      claims: [
        {
          windowKey: 'win-c',
          claims: [
            {
              kind: 'group',
              hostId: toRuntimeExecutionHostId(ENV),
              workspaceKey: WS,
              groupId: 'g-c'
            }
          ]
        }
      ],
      ownerByWorkspace: {}
    })
    beginLayoutFramePositions(ENV)
    noteLayoutFramePosition(1, ENV)

    const calls: { target: unknown; method: string; params: unknown }[] = []
    const replies: LayoutApplyReply[] = [
      { ok: true, result: { groupId: 'g-split-a' }, frameSeq: 4 },
      { ok: true, result: { groupId: 'g-empty-a' }, frameSeq: 4 },
      { ok: true, result: {}, frameSeq: 4 },
      { ok: true, result: {}, frameSeq: 4 },
      // Desktop main local refusal can stamp a local seq far ahead of the remote stream.
      { ok: false, code: 'group_set_changed', frameSeq: 999 },
      // Direct-to-server call once group claims are cleared.
      { ok: true, result: { groupId: 'g-direct' }, frameSeq: 4 }
    ]
    vi.spyOn(runtimeRpcCall, 'callRuntimeRpc').mockImplementation(
      async (target, method, params) => {
        calls.push({ target, method, params })
        return replies.shift() as never
      }
    )

    const applied: unknown[] = []
    const refused: string[] = []
    expect(
      sendLayoutApply(
        mirroredState,
        WS,
        {
          type: 'splitGroup',
          tabId: DESKTOP_SHORT,
          besideGroupId: 'g-a',
          direction: 'right'
        },
        {
          apply: (result, origin) => applied.push({ result, origin }),
          asToday: () => {},
          refused: (code) => refused.push(code)
        }
      )
    ).toBe(true)
    expect(
      sendLayoutApply(
        mirroredState,
        WS,
        {
          type: 'createEmptyGroup',
          groupId: 'g-empty-a',
          split: { besideGroupId: 'g-a', direction: 'right' }
        },
        { apply: () => {}, asToday: () => {} }
      )
    ).toBe(true)
    expect(
      sendLayoutApply(
        mirroredState,
        WS,
        {
          type: 'moveTab',
          tabId: DESKTOP_SHORT,
          toGroupId: 'g-a',
          index: 0,
          afterTabId: DESKTOP_KEEP
        },
        { apply: () => {}, asToday: () => {} }
      )
    ).toBe(true)
    expect(
      sendLayoutApply(
        mirroredState,
        WS,
        {
          type: 'moveTabs',
          toGroupId: 'g-a',
          moves: [{ tabId: DESKTOP_SHORT, index: 0, afterTabId: null }]
        },
        { apply: () => {}, asToday: () => {} }
      )
    ).toBe(true)

    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(4)
    for (const entry of calls) {
      expect(entry.target).toEqual({ kind: 'local' })
      expect(entry.method).toBe('layout.apply')
      expect(entry.params).toMatchObject({
        command: { workspace: WS },
        desktopServer: SERVER_STAMP
      })
    }
    expect(calls[0]!.params).toEqual({
      command: {
        type: 'splitGroup',
        workspace: WS,
        tabId: DESKTOP_SHORT,
        besideGroupId: 'g-a',
        direction: 'right'
      },
      desktopServer: SERVER_STAMP
    })
    expect(applied).toEqual([])
    noteLayoutFramePosition(4, ENV)
    expect(applied).toEqual([
      { result: { groupId: 'g-split-a' }, origin: { framesKey: ENV, routed: true } }
    ])

    // Local desktop-main refusal settles immediately without waiting for remote stream seq 999.
    sendLayoutApply(
      mirroredState,
      WS,
      {
        type: 'splitGroup',
        tabId: DESKTOP_SHORT,
        besideGroupId: 'g-a',
        direction: 'right'
      },
      {
        apply: () => {},
        asToday: () => {},
        refused: (code) => refused.push(code)
      }
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(refused).toEqual(['group_set_changed'])
    expect(redraw).toHaveBeenCalledTimes(1)

    // Unsplit workspace goes straight to paired server without desktop-local metadata.
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} })
    sendLayoutApply(
      mirroredState,
      WS,
      {
        type: 'splitGroup',
        tabId: DESKTOP_SHORT,
        besideGroupId: 'g-a',
        direction: 'right'
      },
      { apply: () => {}, asToday: () => {} }
    )
    await vi.advanceTimersByTimeAsync(0)
    const direct = calls[5]!
    expect(direct.target).toEqual({ kind: 'environment', environmentId: ENV })
    expect(direct.params).toEqual({
      command: {
        type: 'splitGroup',
        workspace: WS,
        tabId: '/ws-a/g2-short.ts',
        besideGroupId: 'g-a',
        direction: 'right'
      }
    })
    expect(direct.params).not.toHaveProperty('desktopServer')
    expect(direct.params).not.toHaveProperty('desktopEditor')
  })

  it('refuses and redraws instead of sending bare layout.apply when paired stream identity is missing', () => {
    const redraw = vi.fn()
    registerPairedRoute({ editorServer: undefined, redraw })
    setWindowOwnershipSnapshot({
      claims: [
        {
          windowKey: 'win-c',
          claims: [
            {
              kind: 'group',
              hostId: toRuntimeExecutionHostId(ENV),
              workspaceKey: WS,
              groupId: 'g-c'
            }
          ]
        }
      ],
      ownerByWorkspace: {}
    })
    const rpcSpy = vi.spyOn(runtimeRpcCall, 'callRuntimeRpc')
    const refused: string[] = []
    expect(
      sendLayoutApply(
        mirroredState,
        WS,
        {
          type: 'splitGroup',
          tabId: DESKTOP_SHORT,
          besideGroupId: 'g-a',
          direction: 'right'
        },
        {
          apply: () => {},
          asToday: () => {},
          refused: (code) => refused.push(code)
        }
      )
    ).toBe(true)
    expect(rpcSpy).not.toHaveBeenCalled()
    expect(redraw).toHaveBeenCalledTimes(1)
    expect(refused).toEqual(['group_set_changed'])
  })
})
