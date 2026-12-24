import { describe, expect, it } from 'vitest'
import { BackendWindowHostCoreCallSchema } from '../../../shared/backend/backend-window-host-contract'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId,
  toSshExecutionHostId
} from '../../../shared/execution-host/execution-host'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import { wt } from '../../../shared/window-ownership/window-ownership.test-fixture'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import { pureClientDraftTabKey } from '../../../shared/workspace-session/pure-client-desktop-overlay'
import { RemoteServerDesktopOverlayStore } from '../workspace-layout/remote-server-desktop-overlay-store'
import { draftResourceKeyOf } from './window-draft-handoff-resolve'
import { WindowOwnershipService } from './window-ownership'
import type { WindowOwnershipPorts } from './window-ownership-ports'

const ENV = 'env-remote-1'
const REMOTE_HOST = toRuntimeExecutionHostId(ENV)
const WS_KEY = 'repo::/srv/ws'
const REMOTE_WS: WorkspaceIdentity = workspaceIdentityOf(REMOTE_HOST, WS_KEY)
const EDIT_PATH = '/srv/ws/a.ts'
const DIFF_PATH = '/srv/ws/b.ts'

function makeLayout(groups: WorkspaceLayout['groups']): WorkspaceLayout {
  return {
    worktreeId: WS_KEY,
    groups,
    tabs: [
      {
        id: 'tab-edit',
        kind: 'editor',
        entityId: EDIT_PATH,
        createdAt: 1,
        customTitle: null,
        color: null
      },
      {
        id: 'tab-diff',
        kind: 'diff',
        entityId: `diff:${WS_KEY}:unstaged:${DIFF_PATH}`,
        createdAt: 2,
        customTitle: null,
        color: null
      }
    ],
    editorFiles: [
      { filePath: EDIT_PATH, relativePath: 'a.ts', language: 'ts', runtimeEnvironmentId: ENV }
    ],
    editorViews: {
      'tab-diff': {
        view: { mode: 'diff', diffSource: 'unstaged' },
        file: {
          worktreeId: WS_KEY,
          filePath: DIFF_PATH,
          relativePath: 'b.ts',
          language: 'ts',
          runtimeEnvironmentId: ENV
        }
      }
    }
  }
}

describe('WindowDraftHandoffCoordinator & ownership commit invariants', () => {
  it('promotes pure-client dirty edit (including empty string) and unstaged diff drafts on claim/move-back, vetoes vanished dirty tabs, and enforces exact adoption confirmation', async () => {
    const overlay = new RemoteServerDesktopOverlayStore()
    const liveWindows = new Set<string>([MAIN_WINDOW_KEY, 'win-child'])
    let currentLayout: WorkspaceLayout | undefined = makeLayout([
      { id: 'g1', tabOrder: ['tab-edit', 'tab-diff'] }
    ])
    const moveFailures: unknown[] = []
    const isPureClient = true
    let pendingStageAction: ((transferId: string, windowKey: string) => void) | null = null

    const service = new WindowOwnershipService()
    const ports: Partial<WindowOwnershipPorts> = {
      windows: {
        isLive: (k) => liveWindows.has(k),
        isReady: (k) => liveWindows.has(k),
        openWindow: ({ windowKey }) => {
          liveWindows.add(windowKey)
          return true
        },
        waitUntilReady: async () => true,
        destroyWindow: (k) => void liveWindows.delete(k),
        closeWindow: () => {},
        focusWindow: () => true,
        requestRelease: async (windowKey, request) => {
          pendingStageAction?.(request.transferId, windowKey)
          return { transferId: request.transferId, heldInput: {} }
        },
        notifyReleaseAborted: () => {},
        broadcastChanged: () => {},
        sendMoved: () => {},
        sendMoveFailed: (_w, notice) => moveFailures.push(notice),
        getBounds: () => null,
        listRegisteredWindowKeys: () => [...liveWindows]
      },
      layout: {
        publishOwnerChange: () => {},
        readWorkspace: (ws) => (ws === REMOTE_WS ? currentLayout : undefined),
        hasLayoutPartition: (ws) => ws === REMOTE_WS,
        editorDrafts: {
          isPureClientEnvironment: (env) => isPureClient && env === ENV,
          transferPureClientDraft: (env, from, to, tabKey, file) =>
            overlay.transferDraft(env, from, to, tabKey, file, (k) => liveWindows.has(k)),
          clearPureClientDraft: (env, from, tabKey) =>
            overlay.clearDraft(env, from, tabKey, (k) => liveWindows.has(k))
        }
      },
      catalog: {
        getMembershipInput: () => ({
          rows: [wt(WS_KEY, 'repo', { hostId: REMOTE_HOST, instanceId: 'i1' })]
        }),
        getRestoreCatalogSnapshot: () => ({
          registeredProjects: new Set(),
          existingFolderWorkspaces: new Set()
        }),
        hasProject: () => false,
        findWorkspaceRow: (hostId, key) => ({
          exists: hostId === REMOTE_HOST && key === WS_KEY,
          isArchived: false
        }),
        getMainActiveWorkspace: () => null,
        getMainActiveRepoId: () => null
      }
    }
    service.setPorts(ports)

    // 1. Move workspace main -> win-child carrying empty-string edit draft + unstaged diff draft.
    pendingStageAction = (transferId, sourceKey) => {
      const res = service.draftHandoff.acceptReleaseDrafts(sourceKey, {
        transferId,
        entries: [
          {
            kind: 'dirty',
            authority: 'server',
            workspaceIdentity: REMOTE_WS,
            worktreeId: WS_KEY,
            environmentId: ENV,
            executionHostId: REMOTE_HOST,
            filePath: EDIT_PATH,
            relativePath: 'a.ts',
            language: 'ts',
            mode: 'edit',
            tabIds: ['tab-edit'],
            dirtyDraftContent: '',
            lastKnownDiskSignature: 'sig-1'
          },
          {
            kind: 'dirty',
            authority: 'server',
            workspaceIdentity: REMOTE_WS,
            worktreeId: WS_KEY,
            environmentId: ENV,
            executionHostId: REMOTE_HOST,
            filePath: DIFF_PATH,
            relativePath: 'b.ts',
            language: 'ts',
            mode: 'diff',
            tabIds: ['tab-diff'],
            dirtyDraftContent: 'diff-v1',
            lastKnownDiskSignature: 'sig-diff-1'
          }
        ]
      })
      expect(res).toEqual({ ok: true })
    }
    const claimed = await service.claim(
      { kind: 'workspace', hostId: REMOTE_HOST, workspaceKey: WS_KEY },
      { windowKey: 'win-child' },
      { cause: 'user' }
    )
    expect(claimed).toEqual({ ok: true, windowKey: 'win-child' })
    const editTabKey = pureClientDraftTabKey(WS_KEY, EDIT_PATH, 'edit')
    const diffTabKey = pureClientDraftTabKey(WS_KEY, DIFF_PATH, 'diff')
    const childRemoteDrafts = service.draftHandoff.readActiveRemoteDraftsForWindow(
      ENV,
      'win-child',
      WS_KEY
    )
    const editToken = childRemoteDrafts?.get(editTabKey)?.handoffToken
    const diffToken = childRemoteDrafts?.get(diffTabKey)?.handoffToken
    expect(typeof editToken).toBe('string')
    expect(typeof diffToken).toBe('string')
    expect(childRemoteDrafts?.get(editTabKey)).toEqual({
      dirtyDraftContent: '',
      lastKnownDiskSignature: 'sig-1',
      handoffToken: editToken,
      handoffHostId: REMOTE_HOST
    })
    expect(childRemoteDrafts?.get(diffTabKey)).toEqual({
      dirtyDraftContent: 'diff-v1',
      lastKnownDiskSignature: 'sig-diff-1',
      handoffToken: diffToken,
      handoffHostId: REMOTE_HOST
    })
    expect(
      service.draftHandoff.readActiveRemoteDraftsForWindow(ENV, MAIN_WINDOW_KEY, WS_KEY)
    ).toBeUndefined()
    expect(
      service.draftHandoff.hasPendingHandoffForWindow(ENV, 'win-child', WS_KEY, EDIT_PATH, 'edit')
    ).toBe(true)
    expect(
      service.draftHandoff.hasHandoffForOtherWindow(ENV, MAIN_WINDOW_KEY, WS_KEY, EDIT_PATH, 'edit')
    ).toBe(true)

    // Wrong token must not lift protection; exact one-time token returns receipt and lifts it.
    expect(
      service.draftHandoff.confirmDraftAdoption('win-child', [
        {
          token: 'stale-wrong-token',
          worktreeId: WS_KEY,
          filePath: EDIT_PATH,
          environmentId: ENV,
          executionHostId: REMOTE_HOST,
          mode: 'edit',
          disposition: 'adopted'
        }
      ])
    ).toEqual({ ok: true, confirmedTokens: [] })
    expect(
      service.draftHandoff.hasPendingHandoffForWindow(ENV, 'win-child', WS_KEY, EDIT_PATH, 'edit')
    ).toBe(true)
    expect(
      service.draftHandoff.confirmDraftAdoption('win-child', [
        {
          token: editToken!,
          worktreeId: WS_KEY,
          filePath: EDIT_PATH,
          environmentId: ENV,
          executionHostId: REMOTE_HOST,
          mode: 'edit',
          disposition: 'adopted'
        },
        {
          token: diffToken!,
          worktreeId: WS_KEY,
          filePath: DIFF_PATH,
          environmentId: ENV,
          executionHostId: REMOTE_HOST,
          mode: 'diff',
          disposition: 'saved'
        }
      ])
    ).toEqual({ ok: true, confirmedTokens: [editToken!, diffToken!] })
    expect(
      service.draftHandoff.hasPendingHandoffForWindow(ENV, 'win-child', WS_KEY, EDIT_PATH, 'edit')
    ).toBe(false)
    // Explicit 'saved' disposition immediately clears the target's desktop overlay bucket.
    expect(
      overlay.getWindowDraftsForWorkspace(ENV, 'win-child', WS_KEY)?.get(diffTabKey)
    ).toBeUndefined()

    // 2. Clean move-back clears stale overlay draft instead of keeping old content alive.
    pendingStageAction = (transferId, sourceKey) => {
      expect(
        service.draftHandoff.acceptReleaseDrafts(sourceKey, {
          transferId,
          entries: [
            {
              kind: 'clean',
              authority: 'server',
              workspaceIdentity: REMOTE_WS,
              worktreeId: WS_KEY,
              environmentId: ENV,
              executionHostId: REMOTE_HOST,
              filePath: EDIT_PATH,
              mode: 'edit',
              tabIds: ['tab-edit']
            },
            {
              kind: 'clean',
              authority: 'server',
              workspaceIdentity: REMOTE_WS,
              worktreeId: WS_KEY,
              environmentId: ENV,
              executionHostId: REMOTE_HOST,
              filePath: DIFF_PATH,
              mode: 'diff',
              tabIds: ['tab-diff']
            }
          ]
        })
      ).toEqual({ ok: true })
    }
    await service.release('win-child')
    expect(service.ownerOf(REMOTE_WS)).toBe(MAIN_WINDOW_KEY)
    expect(overlay.getWindowDraftsForWorkspace(ENV, 'win-child', WS_KEY)).toBeUndefined()
    expect(
      overlay.getWindowDraftsForWorkspace(ENV, MAIN_WINDOW_KEY, WS_KEY)?.get(editTabKey)
    ).toBeUndefined()

    // 3. Vanished dirty tab mid-transfer vetoes commit atomically so ownership rolls back.
    pendingStageAction = (transferId, sourceKey) => {
      expect(
        service.draftHandoff.acceptReleaseDrafts(sourceKey, {
          transferId,
          entries: [
            {
              kind: 'dirty',
              authority: 'server',
              workspaceIdentity: REMOTE_WS,
              worktreeId: WS_KEY,
              environmentId: ENV,
              executionHostId: REMOTE_HOST,
              filePath: EDIT_PATH,
              relativePath: 'a.ts',
              language: 'ts',
              mode: 'edit',
              tabIds: ['tab-edit'],
              dirtyDraftContent: 'must-not-lose'
            }
          ]
        })
      ).toEqual({ ok: true })
      // Simulate tab disappearing from layout before commit runs.
      currentLayout = {
        worktreeId: WS_KEY,
        groups: [{ id: 'g1', tabOrder: [] }],
        tabs: [],
        editorFiles: []
      }
    }
    const vetoed = await service.claim(
      { kind: 'workspace', hostId: REMOTE_HOST, workspaceKey: WS_KEY },
      { windowKey: 'win-child' },
      { cause: 'user' }
    )
    expect(vetoed).toEqual({ ok: false, code: 'commit_failed' })
    expect(service.ownerOf(REMOTE_WS)).toBe(MAIN_WINDOW_KEY)
    expect(moveFailures.length).toBeGreaterThan(0)
    overlay.dispose()
  })

  it('verifies legacyMirror edit drafts against store, rejects legacyMirror dirty diff, and validates backend schema round-trip', async () => {
    const legacyEnv = 'env-legacy'
    const legacyHost = toRuntimeExecutionHostId(legacyEnv)
    const legacyWs = workspaceIdentityOf(legacyHost, WS_KEY)
    const service = new WindowOwnershipService()
    let storedDraft: { dirtyDraftContent: string; lastKnownDiskSignature?: string } | undefined = {
      dirtyDraftContent: 'legacy-edit',
      lastKnownDiskSignature: 'sig-L1'
    }
    const results: unknown[] = []
    service.setPorts({
      windows: {
        isLive: () => true,
        isReady: () => true,
        openWindow: () => true,
        waitUntilReady: async () => true,
        destroyWindow: () => {},
        closeWindow: () => {},
        focusWindow: () => true,
        requestRelease: async (windowKey, request) => {
          // Legacy dirty diff must be refused explicitly.
          results.push(
            service.draftHandoff.acceptReleaseDrafts(windowKey, {
              transferId: request.transferId,
              entries: [
                {
                  kind: 'dirty',
                  authority: 'legacyMirror',
                  workspaceIdentity: legacyWs,
                  worktreeId: WS_KEY,
                  environmentId: legacyEnv,
                  executionHostId: legacyHost,
                  filePath: DIFF_PATH,
                  relativePath: 'b.ts',
                  language: 'ts',
                  mode: 'diff',
                  tabIds: ['tab-diff'],
                  dirtyDraftContent: 'diff-x'
                }
              ]
            })
          )
          // Unverified edit content must be refused.
          results.push(
            service.draftHandoff.acceptReleaseDrafts(windowKey, {
              transferId: request.transferId,
              entries: [
                {
                  kind: 'dirty',
                  authority: 'legacyMirror',
                  workspaceIdentity: legacyWs,
                  worktreeId: WS_KEY,
                  environmentId: legacyEnv,
                  executionHostId: legacyHost,
                  filePath: EDIT_PATH,
                  relativePath: 'a.ts',
                  language: 'ts',
                  mode: 'edit',
                  tabIds: ['tab-edit'],
                  dirtyDraftContent: 'mismatch'
                }
              ]
            })
          )
          // Exact stored legacy edit draft is accepted.
          results.push(
            service.draftHandoff.acceptReleaseDrafts(windowKey, {
              transferId: request.transferId,
              entries: [
                {
                  kind: 'dirty',
                  authority: 'legacyMirror',
                  workspaceIdentity: legacyWs,
                  worktreeId: WS_KEY,
                  environmentId: legacyEnv,
                  executionHostId: legacyHost,
                  filePath: EDIT_PATH,
                  relativePath: 'a.ts',
                  language: 'ts',
                  mode: 'edit',
                  tabIds: ['tab-edit'],
                  dirtyDraftContent: 'legacy-edit',
                  lastKnownDiskSignature: 'sig-L1'
                }
              ]
            })
          )
          return { transferId: request.transferId, heldInput: {} }
        },
        notifyReleaseAborted: () => {},
        broadcastChanged: () => {},
        sendMoved: () => {},
        sendMoveFailed: () => {},
        getBounds: () => null,
        listRegisteredWindowKeys: () => [MAIN_WINDOW_KEY, 'win-2']
      },
      layout: {
        publishOwnerChange: () => {},
        editorDrafts: {
          isPureClientEnvironment: () => false,
          transferPureClientDraft: () => false,
          clearPureClientDraft: () => false,
          readLegacyMirrorDraft: (_env, _ws, path) => (path === EDIT_PATH ? storedDraft : undefined)
        }
      },
      catalog: {
        getMembershipInput: () => ({
          rows: [wt(WS_KEY, 'repo', { hostId: legacyHost, instanceId: 'i1' })]
        }),
        getRestoreCatalogSnapshot: () => ({
          registeredProjects: new Set(),
          existingFolderWorkspaces: new Set()
        }),
        hasProject: () => false,
        findWorkspaceRow: () => ({ exists: true, isArchived: false }),
        getMainActiveWorkspace: () => null,
        getMainActiveRepoId: () => null
      }
    })

    const claimed = await service.claim(
      { kind: 'workspace', hostId: legacyHost, workspaceKey: WS_KEY },
      { windowKey: 'win-2' },
      { cause: 'user' }
    )
    expect(claimed).toEqual({ ok: true, windowKey: 'win-2' })
    expect(results).toEqual([
      { ok: false, reason: 'legacy_mirror_diff_unsupported' },
      { ok: false, reason: 'legacy_mirror_draft_unverified' },
      { ok: true }
    ])
    expect(
      BackendWindowHostCoreCallSchema.safeParse({
        call: 'acceptReleaseDrafts',
        args: {
          windowKey: MAIN_WINDOW_KEY,
          transferId: 'tx-1',
          entries: [
            {
              kind: 'dirty',
              authority: 'local',
              workspaceIdentity: workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, WS_KEY),
              worktreeId: WS_KEY,
              environmentId: null,
              executionHostId: LOCAL_EXECUTION_HOST_ID,
              filePath: EDIT_PATH,
              relativePath: 'a.ts',
              language: 'ts',
              mode: 'edit',
              tabIds: ['tab-edit'],
              dirtyDraftContent: ''
            }
          ]
        }
      }).success
    ).toBe(true)
    expect(pureClientDraftTabKey(WS_KEY, EDIT_PATH, 'edit')).toBe(`${WS_KEY}\0${EDIT_PATH}`)
    expect(pureClientDraftTabKey(WS_KEY, EDIT_PATH, 'diff')).toBe(`${WS_KEY}\0${EDIT_PATH}\0diff`)
    storedDraft = undefined
  })

  it('inherits unadopted handoff with fresh token on rapid A->B->A (even when B has no tabs or sends clean), separates hosts, and invalidates stuck releases before unconfirming (Items 1, 4, 8)', async () => {
    const overlay = new RemoteServerDesktopOverlayStore()
    const liveWindows = new Set<string>([MAIN_WINDOW_KEY, 'win-b', 'win-c'])
    const layout = makeLayout([
      { id: 'g1', tabOrder: ['tab-edit'] },
      { id: 'g2', tabOrder: ['tab-diff'] }
    ])
    let stageFn: ((transferId: string, sourceKey: string) => void) | null = null
    const service = new WindowOwnershipService()
    service.setPorts({
      windows: {
        isLive: (k) => liveWindows.has(k),
        isReady: (k) => liveWindows.has(k),
        openWindow: ({ windowKey }) => {
          liveWindows.add(windowKey)
          return true
        },
        waitUntilReady: async () => true,
        destroyWindow: (k) => void liveWindows.delete(k),
        closeWindow: () => {},
        focusWindow: () => true,
        requestRelease: async (windowKey, request) => {
          stageFn?.(request.transferId, windowKey)
          return { transferId: request.transferId, heldInput: {} }
        },
        notifyReleaseAborted: () => {},
        broadcastChanged: () => {},
        sendMoved: () => {},
        sendMoveFailed: () => {},
        getBounds: () => null,
        listRegisteredWindowKeys: () => [...liveWindows]
      },
      layout: {
        publishOwnerChange: () => {},
        readWorkspace: (ws) => (ws === REMOTE_WS ? layout : undefined),
        hasLayoutPartition: (ws) => ws === REMOTE_WS,
        editorDrafts: {
          isPureClientEnvironment: (env) => env === ENV,
          transferPureClientDraft: (env, from, to, tabKey, file) =>
            overlay.transferDraft(env, from, to, tabKey, file, (k) => liveWindows.has(k)),
          clearPureClientDraft: (env, from, tabKey) =>
            overlay.clearDraft(env, from, tabKey, (k) => liveWindows.has(k))
        }
      },
      catalog: {
        getMembershipInput: () => ({
          rows: [wt(WS_KEY, 'repo', { hostId: REMOTE_HOST, instanceId: 'i1' })]
        }),
        getRestoreCatalogSnapshot: () => ({
          registeredProjects: new Set(),
          existingFolderWorkspaces: new Set()
        }),
        hasProject: () => false,
        findWorkspaceRow: () => ({ exists: true, isArchived: false }),
        getMainActiveWorkspace: () => null,
        getMainActiveRepoId: () => null
      }
    })

    // Third window holds unrelated group g2.
    const claimedC = await service.groups.claimGroup(
      { kind: 'group', hostId: REMOTE_HOST, workspaceKey: WS_KEY, groupId: 'g2' },
      'new-window',
      { cause: 'user' }
    )
    expect(claimedC.ok).toBe(true)
    const winC = claimedC.ok ? claimedC.windowKey : ''

    // Move g1 (dirty edit) main -> win-b; win-b never adopts it.
    stageFn = (transferId, sourceKey) => {
      expect(
        service.draftHandoff.acceptReleaseDrafts(sourceKey, {
          transferId,
          entries: [
            {
              kind: 'dirty',
              authority: 'server',
              workspaceIdentity: REMOTE_WS,
              worktreeId: WS_KEY,
              environmentId: ENV,
              executionHostId: REMOTE_HOST,
              filePath: EDIT_PATH,
              relativePath: 'a.ts',
              language: 'ts',
              mode: 'edit',
              tabIds: ['tab-edit'],
              dirtyDraftContent: 'rapid-roundtrip',
              lastKnownDiskSignature: 'sig-rr'
            }
          ]
        })
      ).toEqual({ ok: true })
    }
    const claimedB = await service.groups.claimGroup(
      { kind: 'group', hostId: REMOTE_HOST, workspaceKey: WS_KEY, groupId: 'g1' },
      'new-window',
      { cause: 'user' }
    )
    expect(claimedB.ok).toBe(true)
    const winB = claimedB.ok ? claimedB.windowKey : ''
    const editTabKey = pureClientDraftTabKey(WS_KEY, EDIT_PATH, 'edit')
    const tokenB = service.draftHandoff
      .readActiveRemoteDraftsForWindow(ENV, winB, WS_KEY)
      ?.get(editTabKey)?.handoffToken
    expect(typeof tokenB).toBe('string')

    // Immediate Move Back while win-b has NOT adopted (even submitting clean must not wipe!).
    stageFn = (transferId, sourceKey) => {
      expect(
        service.draftHandoff.acceptReleaseDrafts(sourceKey, {
          transferId,
          entries: [
            {
              kind: 'clean',
              authority: 'server',
              workspaceIdentity: REMOTE_WS,
              worktreeId: WS_KEY,
              environmentId: ENV,
              executionHostId: REMOTE_HOST,
              filePath: EDIT_PATH,
              mode: 'edit',
              tabIds: ['tab-edit']
            }
          ]
        })
      ).toEqual({ ok: true })
    }
    await service.release(winB)
    const backDraft = service.draftHandoff
      .readActiveRemoteDraftsForWindow(ENV, MAIN_WINDOW_KEY, WS_KEY)
      ?.get(editTabKey)
    expect(backDraft?.dirtyDraftContent).toBe('rapid-roundtrip')
    expect(backDraft?.handoffToken).toBeDefined()
    expect(backDraft?.handoffToken).not.toBe(tokenB)
    expect(
      overlay.getWindowDraftsForWorkspace(ENV, MAIN_WINDOW_KEY, WS_KEY)?.get(editTabKey)
        ?.dirtyDraftContent
    ).toBe('rapid-roundtrip')
    expect(service.draftHandoff.readActiveRemoteDraftsForWindow(ENV, winC, WS_KEY)).toBeUndefined()
    // Old tokenB with identical content/sig must NOT lift the newer inherited handoff.
    expect(
      service.draftHandoff.confirmDraftAdoption(MAIN_WINDOW_KEY, [
        {
          token: tokenB!,
          worktreeId: WS_KEY,
          filePath: EDIT_PATH,
          environmentId: ENV,
          executionHostId: REMOTE_HOST,
          mode: 'edit',
          disposition: 'adopted'
        }
      ])
    ).toEqual({ ok: true, confirmedTokens: [] })
    expect(
      service.draftHandoff.hasPendingHandoffForWindow(
        ENV,
        MAIN_WINDOW_KEY,
        WS_KEY,
        EDIT_PATH,
        'edit'
      )
    ).toBe(true)

    // Item 4: distinct execution hosts with environmentId:null produce distinct resource keys.
    expect(
      draftResourceKeyOf(null, LOCAL_EXECUTION_HOST_ID, 'folder:a', '/shared/x.ts', 'edit')
    ).not.toBe(
      draftResourceKeyOf(null, toSshExecutionHostId('box-1'), 'folder:a', '/shared/x.ts', 'edit')
    )

    // Item 8: queryOrCancelRelease reports in-progress while staged, and cancelIfStuck invalidates before returning unconfirmed.
    let capturedTx = ''
    stageFn = (transferId) => {
      capturedTx = transferId
      expect(service.draftHandoff.queryOrCancelRelease(MAIN_WINDOW_KEY, transferId, false)).toEqual(
        { status: 'in-progress' }
      )
      expect(service.draftHandoff.queryOrCancelRelease(MAIN_WINDOW_KEY, transferId, true)).toEqual({
        status: 'unconfirmed'
      })
      expect(
        service.draftHandoff.acceptReleaseDrafts(MAIN_WINDOW_KEY, {
          transferId,
          entries: []
        })
      ).toEqual({ ok: false, reason: 'release_not_active' })
    }
    const invalidatedClaim = await service.groups.claimGroup(
      { kind: 'group', hostId: REMOTE_HOST, workspaceKey: WS_KEY, groupId: 'g1' },
      'new-window',
      { cause: 'user' }
    )
    expect(invalidatedClaim).toEqual({ ok: false, code: 'commit_failed' })
    expect(capturedTx).not.toBe('')
    overlay.dispose()
  })
})
