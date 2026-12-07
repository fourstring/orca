import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('electron', async (original) => ({
  ...(await original<object>()),
  ipcMain: {
    handle: (c: string, h: (...args: unknown[]) => unknown) => handlers.set(c, h),
    on: () => {},
    removeHandler: (c: string) => handlers.delete(c),
    removeAllListeners: () => {}
  }
}))

import {
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import {
  getDefaultPersistedState,
  getDefaultWorkspaceSession
} from '../../../../shared/orca-profiles/constants'
import { ownedEditorFileId } from '../../../../shared/workspace-session/workspace-session-pane-ownership'
import { hostWorktreeTarget } from '../../../../shared/worktree/host-qualified-identity'
import { MULTI_WINDOW_IPC_CHANNELS } from '../../../../shared/multi-window/window-bus-protocol'
import { createRendererShutdownCheckpointService } from '../../../core-desktop/renderer-shutdown-checkpoint-service'
import { registerMultiWindowSessionHandlers } from '../../../ipc/multi-window-session'
import { registerMultiWindowIpc } from '../../../ipc/register-multi-window-ipc'
import { registerSessionHandlers } from '../../../ipc/session'
import type { OrcaRuntimeService } from '../../../runtime/orca-runtime'
import { windowRegistry } from '../../../window/registry/managed-window-registry'
import {
  createTestManagedWindow,
  registerTestPrimaryWindow
} from '../../../window/registry/testing/test-managed-window'
import { parseHydratableAuxiliaryDeckResponse } from '../../../../shared/multi-window/auxiliary-deck-hydration-resolution'
import { rewriteWslDriveUncState } from '../../../wsl/filesystem/wsl-drive-unc-state-rewrite'
import { wslMoveCutoverFixture } from '../../__fixtures__/wsl-mover/wsl-move-cutover-fixture'
import { seedWslMoveCutover } from '../../__fixtures__/wsl-mover/wsl-move-journal-seeding'
import { wslMoveDesktopRewriteContext } from '../../moving-wsl-projects/desktop-state/wsl-move-desktop-rewrite'
import { applyWslMoveSessionFocus } from '../../moving-wsl-projects/desktop-state/wsl-move-main-rewrite-stores'
import { wslMoveRewriteScope } from '../../moving-wsl-projects/desktop-state/wsl-move-rewrite-scope'
import { projectWslMoveState } from '../../moving-wsl-projects/manifest-scope/wsl-move-state-projection'
import { loadWslMoveFence } from '../../moving-wsl-projects/quiescence/wsl-move-scope-guard'
import { wslMoveReleasedSessionFocusPatch } from '../../moving-wsl-projects/terminal-state/wsl-move-session-rewrite'
import {
  closeTestStores,
  createStore,
  registerWorkspaceRepos,
  testState
} from '../../persistence-test-harness'
import { pruneWorktreeStateForRepo } from '../../tracking-repos/repo-worktree-pruning'
import {
  getAuxiliaryEditorDeck,
  patchAuxiliaryEditorDeck
} from './auxiliary-editor-deck-operations'

const runtimeStub = {
  shutdownReconnectFactsFor: () => ({
    activeWorktreeIdsOnShutdown: undefined,
    remoteSessionIdsByTabId: undefined,
    activeConnectionIdsAtShutdown: undefined
  }),
  closeTerminalSurfaceFromRenderer: async () => {}
} satisfies Pick<
  OrcaRuntimeService,
  'shutdownReconnectFactsFor' | 'closeTerminalSurfaceFromRenderer'
>

const openFile = (filePath: string, relativePath: string, worktreeId: string, draft?: string) => ({
  filePath,
  relativePath,
  worktreeId,
  language: 'typescript',
  ...(draft !== undefined ? { dirtyDraftContent: draft } : {})
})

const makeDeck = (wt: string, fp: string, tabId = fp, draft?: string, host?: ExecutionHostId) => ({
  deckOpenFilesByWorkspace: { [wt]: [openFile(fp, 'index.ts', wt, draft)] },
  deckActiveFileByWorkspace: { [wt]: tabId },
  deckTabsByWorkspace: {
    [wt]: [
      {
        id: tabId,
        entityId: tabId,
        groupId: 'g-1',
        worktreeId: wt,
        ...(host ? { executionHostId: host } : {}),
        contentType: 'editor' as const,
        label: 'index.ts',
        customLabel: null,
        color: null,
        sortOrder: 0,
        createdAt: 100
      }
    ]
  },
  deckGroupsByWorkspace: {
    [wt]: [{ id: 'g-1', worktreeId: wt, activeTabId: tabId, tabOrder: [tabId] }]
  },
  deckLayoutsByWorkspace: { [wt]: { type: 'leaf' as const, groupId: 'g-1' } },
  deckActiveGroupByWorkspace: { [wt]: 'g-1' }
})

const rightDeck = (store: ReturnType<typeof createStore>) =>
  store.getWorkspaceSession('local').auxiliaryEditorDecksBySlot?.['right-sidebar']

let primaryWindow = registerTestPrimaryWindow({ webContentsId: 41 })
primaryWindow.unregister()

beforeEach(() => {
  primaryWindow = registerTestPrimaryWindow({ webContentsId: 41 })
  testState.dir = mkdtempSync(join(tmpdir(), 'orca-aux-decks-'))
})

afterEach(async () => {
  primaryWindow.unregister()
  await closeTestStores()
  handlers.clear()
  rmSync(join(testState.dir, 'orcad-migration-cutovers-wsl'), { recursive: true, force: true })
  loadWslMoveFence(testState.dir)
  rmSync(testState.dir, { recursive: true, force: true })
})

function setupPrimaryStore(...worktreeIds: string[]) {
  const store = createStore()
  registerWorkspaceRepos(store, ...worktreeIds)
  registerSessionHandlers(store, runtimeStub)
  const checkpoints = createRendererShutdownCheckpointService(store)
  const saveFromPrimary = async (payload = getDefaultWorkspaceSession()) => {
    expect(await handlers.get('session:set')!(primaryWindow.event, payload)).toEqual({
      status: 'applied'
    })
    const staged = checkpoints.stage({ sessions: [{ state: payload }], ui: {} })
    expect(staged.staged).toEqual({ ok: true })
    await staged.durable
    store.flush()
  }
  return { store, saveFromPrimary }
}

describe('auxiliaryEditorDecksBySlot persistence and migrations', () => {
  it('preserves stored auxiliary decks across applied primary session:set and shutdown staging with a frozen WSL project', async () => {
    const wslWt = 'repo-wsl::\\\\wsl.localhost\\Ubuntu\\home\\dev\\w'
    const { store, saveFromPrimary } = setupPrimaryStore(wslWt, 'repo-1::/repo')
    const deck = makeDeck('repo-1::/repo', '/repo/a.ts', '/repo/a.ts', 'const draft = 1\n')
    expect(patchAuxiliaryEditorDeck(store, 'right-sidebar', deck)).toBe(true)

    store.setWorkspaceSession(
      { ...store.getWorkspaceSession('local'), lastVisitedAtByWorktreeId: { [wslWt]: 1 } },
      'local'
    )
    loadWslMoveFence(testState.dir)
    const cutover = wslMoveCutoverFixture(
      'm1',
      'destination-committed',
      {},
      { repoIds: ['repo-wsl'] }
    )
    seedWslMoveCutover(testState.dir, cutover)

    await saveFromPrimary({
      ...getDefaultWorkspaceSession(),
      activeRepoId: 'repo-1',
      auxiliaryEditorDecksBySlot: {}
    })

    expect(rightDeck(createStore())?.deckOpenFilesByWorkspace).toEqual({
      'repo-1::/repo': [
        {
          filePath: '/repo/a.ts',
          relativePath: 'index.ts',
          worktreeId: 'repo-1::/repo',
          language: 'typescript',
          dirtyDraftContent: 'const draft = 1\n'
        }
      ]
    })
  })

  it('writes an explicit {} tombstone when clearing a slot and never resurrects the old deck on primary save', async () => {
    const { store, saveFromPrimary } = setupPrimaryStore('repo-1::/repo')
    patchAuxiliaryEditorDeck(store, 'right-sidebar', makeDeck('repo-1::/repo', '/repo/old.ts'))
    store.flush()

    expect(patchAuxiliaryEditorDeck(store, 'right-sidebar', {})).toBe(true)
    expect(store.getWorkspaceSession('local').auxiliaryEditorDecksBySlot).toEqual({})
    await saveFromPrimary({ ...getDefaultWorkspaceSession(), activeRepoId: 'repo-1' })

    const reloaded = createStore()
    expect(reloaded.getWorkspaceSession('local').auxiliaryEditorDecksBySlot).toEqual({})
    expect(getAuxiliaryEditorDeck(reloaded, 'right-sidebar')).toBeNull()
  })

  it('rewrites auxiliary decks across production WSL move, undo release, and UNC-to-drive conversion', () => {
    const store = createStore()
    const uncPath = '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\alice\\app'
    const uncWt = `repo-1::${uncPath}`
    const uncFile = `${uncPath}\\src\\index.ts`
    const linuxWt = 'repo-1::/mnt/c/Users/alice/app'
    const linuxFile = '/mnt/c/Users/alice/app/src/index.ts'
    const destHost = toRuntimeExecutionHostId('wsl:Ubuntu')

    registerWorkspaceRepos(store, uncWt)
    store.setWorkspaceSession(
      { ...store.getWorkspaceSession('local'), lastVisitedAtByWorktreeId: { [uncWt]: 1 } },
      'local'
    )
    const uncTab = ownedEditorFileId(uncFile, uncWt, 'local')
    const initialDeck = {
      ...makeDeck(uncWt, uncFile, uncTab, 'raw', 'local'),
      deckOpenFilesByWorkspace: { [uncWt]: [openFile(uncFile, 'src\\index.ts', uncWt, 'raw')] }
    }
    patchAuxiliaryEditorDeck(store, 'right-sidebar', initialDeck)
    const before = structuredClone(store.getWorkspaceSession('local'))

    const cutover = wslMoveCutoverFixture(
      'm1',
      'destination-committed',
      {},
      { repoIds: ['repo-1'] }
    )
    loadWslMoveFence(testState.dir)
    seedWslMoveCutover(testState.dir, cutover)
    const scope = wslMoveRewriteScope(wslMoveDesktopRewriteContext(testState.dir, cutover))

    expect(applyWslMoveSessionFocus(store, scope)).toBe(true)
    const moved = store.getWorkspaceSession('local')
    expect(rightDeck(store)?.deckOpenFilesByWorkspace[linuxWt]).toEqual([
      {
        filePath: '/mnt/c/Users/alice/app/src/index.ts',
        relativePath: 'src/index.ts',
        worktreeId: 'repo-1::/mnt/c/Users/alice/app',
        language: 'typescript',
        dirtyDraftContent: 'raw',
        runtimeEnvironmentId: 'wsl:Ubuntu'
      }
    ])
    expect(rightDeck(store)?.deckTabsByWorkspace[linuxWt]?.[0]).toMatchObject({
      id: ownedEditorFileId(linuxFile, linuxWt, 'wsl:Ubuntu'),
      worktreeId: 'repo-1::/mnt/c/Users/alice/app',
      executionHostId: 'runtime:wsl%3AUbuntu'
    })

    const base = getDefaultPersistedState('/home/alice')
    const proj = {
      distro: 'Ubuntu',
      repoIds: new Set(['repo-1']),
      folderWorkspaceIds: new Set<string>(),
      ownerHostId: destHost,
      hostAliases: ['local', destHost, 'wsl:Ubuntu']
    }
    expect(projectWslMoveState({ state: base, session: before }, proj)).toEqual(
      projectWslMoveState({ state: base, session: moved }, proj)
    )

    expect(applyWslMoveSessionFocus(store, scope, wslMoveReleasedSessionFocusPatch)).toBe(true)
    expect(rightDeck(store)?.deckOpenFilesByWorkspace[uncWt]?.[0]?.filePath).toBe(
      '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\alice\\app\\src\\index.ts'
    )
    expect(rightDeck(store)?.deckTabsByWorkspace[uncWt]?.[0]?.executionHostId).toBe('local')

    const repoRow = {
      id: 'repo-1',
      path: uncPath,
      displayName: 'a',
      badgeColor: '#000',
      addedAt: 1
    }
    const { state: converted } = rewriteWslDriveUncState(
      { ...base, repos: [repoRow], workspaceSession: store.getWorkspaceSession('local') },
      { distro: 'Ubuntu', repoIds: ['repo-1'], folderWorkspaceIds: [] }
    )
    const driveFiles =
      converted.workspaceSession.auxiliaryEditorDecksBySlot?.['right-sidebar']
        ?.deckOpenFilesByWorkspace
    expect(driveFiles?.['repo-1::C:\\Users\\alice\\app']?.[0]?.filePath).toBe(
      'C:\\Users\\alice\\app\\src\\index.ts'
    )
  })

  it('prunes only the target workspace or local repo copy while keeping an unmarked SSH workspace dirty draft byte-identical', () => {
    const store = createStore()
    registerWorkspaceRepos(store, 'repo-1::/wt-del', 'repo-1::/wt-local')
    const sshDeck = makeDeck('repo-1::/ssh-wt', '/ssh-wt/r.ts', 'tab-ssh', 'export const ssh = 7\n')
    patchAuxiliaryEditorDeck(store, 'right-sidebar', {
      ...sshDeck,
      deckOpenFilesByWorkspace: {
        'repo-1::/wt-del': [openFile('/wt-del/a.ts', 'a.ts', 'repo-1::/wt-del')],
        'repo-1::/wt-local': [openFile('/wt-local/b.ts', 'b.ts', 'repo-1::/wt-local', 'local')],
        ...sshDeck.deckOpenFilesByWorkspace
      }
    })

    store.removeWorkspaceSessionStateForWorktree(
      hostWorktreeTarget({ id: 'repo-1::/wt-del', hostId: 'local' })
    )
    expect(Object.keys(rightDeck(store)?.deckOpenFilesByWorkspace ?? {})).toEqual([
      'repo-1::/wt-local',
      'repo-1::/ssh-wt'
    ])

    const sshRepo = {
      id: 'repo-1',
      path: '/ssh-wt',
      displayName: 'r1',
      badgeColor: '#000',
      addedAt: 1,
      executionHostId: 'ssh:prod' as const
    }
    const state = {
      ...getDefaultPersistedState('/home/alice'),
      repos: [sshRepo],
      worktreeIdentityAliases: { 'ssh:prod|repo-1::/ssh-wt': ['wt2:ssh%3Aprod:inst-1'] },
      workspaceSession: store.getWorkspaceSession('local')
    }
    pruneWorktreeStateForRepo(state, 'repo-1', 'local', () => {})

    expect(
      state.workspaceSession.auxiliaryEditorDecksBySlot?.['right-sidebar']?.deckOpenFilesByWorkspace
    ).toEqual({
      'repo-1::/ssh-wt': [
        {
          filePath: '/ssh-wt/r.ts',
          relativePath: 'index.ts',
          worktreeId: 'repo-1::/ssh-wt',
          language: 'typescript',
          dirtyDraftContent: 'export const ssh = 7\n'
        }
      ]
    })
  })

  it('distinguishes unavailable, fenced, empty, corrupt, and valid getAuxiliaryDecks responses to prevent deck erasure', async () => {
    const store = createStore()
    registerWorkspaceRepos(store, 'repo-1::/repo')
    const auxWin = createTestManagedWindow({
      browserWindowId: 9,
      webContentsId: 99,
      frameToken: 'frame-aux-test'
    })
    const unregisterAux = windowRegistry.registerWindow({
      windowId: 'win_aux_1',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: TestManagedWindow satisfies ManagedBrowserWindowLike members used by windowRegistry.
      window: auxWin as never
    })
    const auxEvent = { sender: auxWin.webContents, senderFrame: auxWin.webContents.mainFrame }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: registerMultiWindowIpc only records context without invoking runtime methods during GET_AUXILIARY_DECKS.
    registerMultiWindowIpc({ store, runtime: runtimeStub as unknown as OrcaRuntimeService })
    try {
      const getDecks = handlers.get(MULTI_WINDOW_IPC_CHANNELS.GET_AUXILIARY_DECKS)!
      let fenced = true
      const disposeSession = registerMultiWindowSessionHandlers(store, () => fenced)
      try {
        fenced = false
        const emptyReply = await getDecks(auxEvent, 'right-sidebar')
        expect(emptyReply).toEqual({ status: 'ok', deck: null })
        expect(parseHydratableAuxiliaryDeckResponse(emptyReply)).toEqual({
          status: 'empty'
        })

        const savedDeck = makeDeck('repo-1::/repo', '/repo/main.ts', 'tab-1', 'dirty draft\n')
        expect(patchAuxiliaryEditorDeck(store, 'right-sidebar', savedDeck)).toBe(true)

        fenced = true
        const fencedReply = await getDecks(auxEvent, 'right-sidebar')
        expect(fencedReply).toEqual({ status: 'fenced' })
        expect(parseHydratableAuxiliaryDeckResponse(fencedReply)).toEqual({ status: 'locked' })

        fenced = false
        const okReply = await getDecks(auxEvent, 'right-sidebar')
        expect(parseHydratableAuxiliaryDeckResponse(okReply)).toMatchObject({
          status: 'hydrated',
          deck: {
            deckOpenFilesByWorkspace: {
              'repo-1::/repo': [expect.objectContaining({ dirtyDraftContent: 'dirty draft\n' })]
            }
          }
        })

        expect(parseHydratableAuxiliaryDeckResponse({ status: 'ok', deck: 'corrupt' })).toEqual({
          status: 'locked'
        })
        expect(
          parseHydratableAuxiliaryDeckResponse({
            status: 'ok',
            deck: { deckOpenFilesByWorkspace: { 'repo-1::/repo': [{ unexpectedFutureShape: 1 }] } }
          })
        ).toEqual({ status: 'locked' })
      } finally {
        disposeSession()
      }

      const unavailableReply = await getDecks(auxEvent, 'right-sidebar')
      expect(unavailableReply).toEqual({ status: 'unavailable' })
      expect(parseHydratableAuxiliaryDeckResponse(unavailableReply)).toEqual({ status: 'locked' })
    } finally {
      unregisterAux()
    }
  })
})
