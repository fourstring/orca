// @vitest-environment happy-dom
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js'
import { afterEach, describe, expect, it } from 'vitest'
import { buildComparableEditorFileKey } from '../../../../../../shared/multi-window/comparable-editor-file-key'
import { LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'
import { installLoopbackWindowBusForTests } from '@/window-bus/window-bus-client'
import {
  useWindowTopologyStore,
  type WindowTopologyEntry
} from '@/window-bus/window-topology-store'
import { createFakeLspClient } from '../monaco-bridge/monaco-lsp-bridge-test-harness'
import { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import { OrcaWorkspaceBulkEditService } from './orca-workspace-bulk-edit-service'

const PRIMARY_DESC: WindowTopologyEntry = {
  windowId: 'win_primary',
  role: 'primary',
  slotKey: 'primary',
  surfaceKind: null
}

const AUX_DESC: WindowTopologyEntry = {
  windowId: 'win_aux_1',
  role: 'auxiliary-workbench',
  slotKey: 'right-sidebar',
  surfaceKind: 'right-sidebar'
}

describe('OrcaWorkspaceBulkEditService cross-window dirty-buffer lease guard', () => {
  const createdModels: monaco.editor.ITextModel[] = []
  let restoreLoopback: (() => void) | null = null
  const originalWindowsApi = window.api?.windows

  afterEach(() => {
    for (const model of createdModels.splice(0)) {
      model.dispose()
    }
    restoreLoopback?.()
    restoreLoopback = null
    useWindowTopologyStore.getState().resetTopology()
    if (window.api) {
      Object.assign(window.api, { windows: originalWindowsApi })
    }
  })

  it('aborts LSP workspace edits before mutating buffers or disk when another Orca window holds a dirty lease on an affected file or renamed directory', async () => {
    const loopback = installLoopbackWindowBusForTests()
    restoreLoopback = loopback.restore
    loopback.cluster.addPeer({
      windowId: 'win_aux_1',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })

    useWindowTopologyStore.getState().applyTopologySnapshot({
      windows: [PRIMARY_DESC, AUX_DESC]
    })

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub supplies the subset of window.api.windows fields read by findCrossWindowDirtyWorkspaceEditConflict.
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

    let leasedEntries = [
      {
        comparableKey: buildComparableEditorFileKey({
          hostId: 'local',
          filePath: '/repo/src/nested/helper.ts',
          platform: 'linux'
        }),
        ownerWindowId: 'win_aux_1',
        ownerSlotKey: 'right-sidebar',
        worktreeId: 'wt-1',
        fileId: 'file-aux-1',
        filePath: '/repo/src/nested/helper.ts',
        relativePath: 'src/nested/helper.ts'
      }
    ]
    loopback.cluster.registerMainHandler('dirtyBufferLease', {
      list: () => ({
        leases: leasedEntries
      })
    })

    const modelA = monaco.editor.createModel(
      'export const count = 1;\n',
      'typescript',
      monaco.Uri.parse('file:///repo/src/a.ts')
    )
    createdModels.push(modelA)

    const fake = createFakeLspClient()
    let diskApplyCalls = 0
    fake.client.applyWorkspaceEdit = async () => {
      diskApplyCalls += 1
      return {
        applied: true,
        modifiedDiskPaths: [],
        createdPaths: [],
        deletedPaths: [],
        renamedPaths: []
      }
    }

    const registry = new MonacoLspCapabilityRegistry({ monaco, client: fake.client })
    const ctxA = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: 'id:wt-1',
      filePath: '/repo/src/a.ts',
      languageId: 'typescript',
      documentUri: 'file:///repo/src/a.ts'
    }
    registry.registerModelContext(modelA.uri.toString(), ctxA)

    const conflictToasts: string[] = []
    const service = new OrcaWorkspaceBulkEditService({
      registry,
      onConflictToast: (msg) => conflictToasts.push(msg)
    })

    // 1. Direct text edit targeting the auxiliary window's dirty file must abort cleanly.
    const directBlocked = await service.applyWorkspaceEdit({
      context: ctxA,
      model: modelA,
      edit: {
        documentChanges: [
          {
            textDocument: { uri: 'file:///repo/src/a.ts', version: null },
            edits: [
              {
                range: { start: { line: 0, character: 21 }, end: { line: 0, character: 22 } },
                newText: '2'
              }
            ]
          },
          {
            textDocument: { uri: 'file:///repo/src/nested/helper.ts', version: null },
            edits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                newText: '// header\n'
              }
            ]
          }
        ]
      }
    })
    expect(directBlocked).toBe(false)
    expect(modelA.getValue()).toBe('export const count = 1;\n')
    expect(diskApplyCalls).toBe(0)
    expect(conflictToasts).toEqual([
      'Workspace edit aborted: "src/nested/helper.ts" has unsaved changes in another Orca window. Save or discard those changes first.'
    ])

    // 2. Directory rename of an ancestor directory containing the dirty file must also abort.
    conflictToasts.length = 0
    const renameBlocked = await service.applyWorkspaceEdit({
      context: ctxA,
      model: modelA,
      edit: {
        documentChanges: [
          {
            kind: 'rename',
            oldUri: 'file:///repo/src/nested',
            newUri: 'file:///repo/src/relocated'
          }
        ]
      }
    })
    expect(renameBlocked).toBe(false)
    expect(diskApplyCalls).toBe(0)
    expect(conflictToasts).toHaveLength(1)

    // 3. Same-window lease or different SSH host lease does not block this window's edit.
    leasedEntries = [
      {
        ...leasedEntries[0]!,
        ownerWindowId: 'win_primary'
      },
      {
        ...leasedEntries[0]!,
        comparableKey: buildComparableEditorFileKey({
          hostId: 'ssh:remote-box',
          filePath: '/repo/src/a.ts',
          platform: 'linux'
        })
      }
    ]
    conflictToasts.length = 0
    const allowed = await service.applyWorkspaceEdit({
      context: ctxA,
      model: modelA,
      edit: {
        documentChanges: [
          {
            textDocument: { uri: 'file:///repo/src/a.ts', version: null },
            edits: [
              {
                range: { start: { line: 0, character: 21 }, end: { line: 0, character: 22 } },
                newText: '2'
              }
            ]
          }
        ]
      }
    })
    expect(allowed).toBe(true)
    expect(modelA.getValue()).toBe('export const count = 2;\n')
    expect(conflictToasts).toEqual([])
    registry.dispose()
  })
})
