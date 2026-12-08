// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import {
  makeRepo,
  makeWorktree
} from '@/components/worktree-jump/worktree-jump-palette-test-fixtures'
import { useAppStore } from '@/store/index'
import {
  adoptAuxiliaryDeckIntoPrimaryStore,
  handleAdoptDetachedEditorTabs
} from './adopt-detached-editor-tabs'
import { isKnownPrimaryWorkspace } from './right-sidebar-delegation-payload-parsers'
import { installLoopbackWindowBusForTests } from './window-bus-client'
import { startWorkbenchDirtyBufferLeasePublisher } from './workbench-dirty-buffer-lease-publisher'

describe('adoptAuxiliaryDeckIntoPrimaryStore & primary dirty-buffer lease publication', () => {
  const originalWindowsApi = window.api?.windows
  let restoreLoopback: (() => void) | null = null

  afterEach(() => {
    restoreLoopback?.()
    restoreLoopback = null
    useAppStore.setState({
      openFiles: [],
      editorDrafts: {},
      strandedEditorDrafts: {},
      workspaceSessionReady: false
    })
    if (window.api) {
      Object.assign(window.api, { windows: originalWindowsApi })
    }
  })

  it('publishes primary dirty buffer leases and preserves both drafts without silent overwrite when primary and auxiliary hold conflicting dirty drafts on redock or stranded recovery', async () => {
    const loopback = installLoopbackWindowBusForTests()
    restoreLoopback = loopback.restore

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub supplies the subset of window.api.windows fields read by the lease publisher and redock admission check.
    const stubWindowsApi = {
      ...window.api?.windows,
      canDetachWindows: true,
      bootstrap: {
        windowId: 'win_primary',
        role: 'primary',
        slotKey: 'primary',
        surfaceKind: null,
        initialTheme: 'dark'
      }
    } as Window['api']['windows']
    window.api = {
      ...window.api,
      windows: stubWindowsApi
    }

    const acquiredLeases: unknown[] = []
    loopback.primaryClient.subscribeWindowEvent('dirtyBufferLease.acquire', () => {})
    const mainSpy = loopback.cluster.addPeer({
      windowId: 'win_aux_probe',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })
    mainSpy.dispose()

    const repo = { ...makeRepo(), id: 'repo-1', path: '/repo' }
    const wt = makeWorktree('wt-1', 'wt-1', { repoId: 'repo-1', path: '/repo' })
    useAppStore.setState({
      repos: [repo],
      worktreesByRepo: { 'repo-1': [wt] },
      activeRepoId: 'repo-1',
      activeWorktreeId: 'wt-1',
      workspaceSessionReady: true,
      openFiles: [],
      editorDrafts: {},
      strandedEditorDrafts: {}
    })
    expect(isKnownPrimaryWorkspace(useAppStore.getState(), 'wt-1')).toBe(true)

    // Verify primary workbench lease publisher emits dirtyBufferLease.acquire on primary dirty edits.
    const rawPrimaryBusPost = window.api.windows
    let postedMainTopics: string[] = []
    const origEmit = loopback.primaryClient.emitWindowEvent.bind(loopback.primaryClient)
    loopback.primaryClient.emitWindowEvent = (target, topic, payload) => {
      postedMainTopics.push(topic)
      acquiredLeases.push(payload)
      origEmit(target, topic, payload)
    }
    void rawPrimaryBusPost

    const stopPublisher = startWorkbenchDirtyBufferLeasePublisher()
    const fileId = useAppStore.getState().openFile({
      filePath: '/repo/src/shared.ts',
      relativePath: 'src/shared.ts',
      worktreeId: 'wt-1',
      language: 'typescript',
      mode: 'edit'
    })
    useAppStore.getState().setEditorDraft(fileId, 'export const primaryDraft = 1;\n')
    useAppStore.getState().markFileDirty(fileId, true)

    expect(postedMainTopics).toContain('dirtyBufferLease.acquire')

    // Redock with conflicting auxiliary dirty draft: primary's live draft stays intact AND auxiliary's draft is saved in strandedEditorDrafts.
    const emptyDeckTopology = {
      deckTabsByWorkspace: {},
      deckGroupsByWorkspace: {},
      deckLayoutsByWorkspace: {},
      deckActiveGroupByWorkspace: {}
    }
    await adoptAuxiliaryDeckIntoPrimaryStore(
      {
        ...emptyDeckTopology,
        deckOpenFilesByWorkspace: {
          'wt-1': [
            {
              filePath: '/repo/src/shared.ts',
              relativePath: 'src/shared.ts',
              worktreeId: 'wt-1',
              language: 'typescript',
              dirtyDraftContent: 'export const auxDraft = 2;\n'
            }
          ]
        },
        deckActiveFileByWorkspace: { 'wt-1': '/repo/src/shared.ts' }
      },
      'redock'
    )

    expect(useAppStore.getState().editorDrafts[fileId]).toBe('export const primaryDraft = 1;\n')
    expect(useAppStore.getState().strandedEditorDrafts['wt-1']).toEqual([
      expect.objectContaining({
        filePath: '/repo/src/shared.ts',
        dirtyDraftContent: 'export const auxDraft = 2;\n'
      })
    ])

    // Second conflicting redock updates strandedEditorDrafts via overwriteExisting: true (proving known-workspace conflict path ran).
    await adoptAuxiliaryDeckIntoPrimaryStore(
      {
        ...emptyDeckTopology,
        deckOpenFilesByWorkspace: {
          'wt-1': [
            {
              filePath: '/repo/src/shared.ts',
              relativePath: 'src/shared.ts',
              worktreeId: 'wt-1',
              language: 'typescript',
              dirtyDraftContent: 'export const auxDraft = 3;\n'
            }
          ]
        },
        deckActiveFileByWorkspace: { 'wt-1': '/repo/src/shared.ts' }
      },
      'redock'
    )
    expect(useAppStore.getState().editorDrafts[fileId]).toBe('export const primaryDraft = 1;\n')
    expect(useAppStore.getState().strandedEditorDrafts['wt-1']).toEqual([
      expect.objectContaining({
        filePath: '/repo/src/shared.ts',
        dirtyDraftContent: 'export const auxDraft = 3;\n'
      })
    ])

    // Fail-closed check when auxiliaryClose.canAcceptRedockAdoption is unregistered / throws HANDLER_ERROR.
    const rejected = await handleAdoptDetachedEditorTabs({
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      deck: null
    })
    expect(rejected).toEqual({ durable: false })

    stopPublisher()
    expect(postedMainTopics).toContain('dirtyBufferLease.release')
  })
})
