import { describe, expect, it } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../execution-host/execution-host'
import { ownedEditorFileId } from '../../workspace-session/workspace-session-pane-ownership'
import type { PublishedWorkspaceLayout } from './workspace-layout-published'
import { editorDiffDraftKey, editorFileKey } from '../editor-tabs/workspace-layout-editor-tab-file'
import {
  createDesktopEditorEntityIdResolver,
  desktopEditorEntityId,
  serverEditorFileId,
  serverLayoutForDesktop
} from './server-layout-ids'

function legacyDesktopEditorEntityId(
  entityId: string,
  layout: PublishedWorkspaceLayout,
  environmentId: string
): string {
  const filePath =
    layout.editorFiles.find(
      (candidate) =>
        ownedEditorFileId(candidate.filePath, layout.worktreeId, candidate.runtimeEnvironmentId) ===
        entityId
    )?.filePath ??
    (layout.editorFiles.some((candidate) => candidate.filePath === entityId) ? entityId : null)
  return filePath === null
    ? entityId
    : ownedEditorFileId(filePath, layout.worktreeId, environmentId)
}

describe('server-layout-ids indexed editor resolution', () => {
  it('matches legacy full-scan translation on owned IDs, bare paths, duplicates and encoded paths', () => {
    const worktreeId = 'repo-1::/Users/dev/project:main'
    const envId = 'env-paired-1'
    const sharedPath = '/Users/dev/project/src/shared%20file #1.ts'
    const winPath = 'C:\\Users\\dev\\repo\\a b.ts'
    const unicodePath = '/Users/dev/project/src/파일.ts'
    const literalPrefixPath = 'editor:literal:name.ts'

    const ownedSharedLocal = ownedEditorFileId(sharedPath, worktreeId, undefined)
    const ownedSharedRemote = ownedEditorFileId(sharedPath, worktreeId, 'remote-a')
    const ownedUnicode = ownedEditorFileId(unicodePath, worktreeId, undefined)
    const ownedWin = ownedEditorFileId(winPath, worktreeId, undefined)

    const layout: PublishedWorkspaceLayout = {
      worktreeId,
      groups: [{ id: 'grp-1', tabIds: ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 'term-1'] }],
      groupLayout: { type: 'leaf', groupId: 'grp-1' },
      tabs: [
        {
          id: 't1',
          kind: 'editor',
          entityId: ownedSharedLocal,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 1,
          customTitle: null,
          color: null
        },
        {
          id: 't2',
          kind: 'editor',
          entityId: ownedSharedRemote,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 2,
          customTitle: null,
          color: null
        },
        {
          id: 't3',
          kind: 'editor',
          entityId: sharedPath,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 3,
          customTitle: null,
          color: null
        },
        {
          id: 't4',
          kind: 'editor',
          entityId: winPath,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 4,
          customTitle: null,
          color: null
        },
        {
          id: 't5',
          kind: 'editor',
          entityId: ownedUnicode,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 5,
          customTitle: null,
          color: null
        },
        {
          id: 't6',
          kind: 'editor',
          entityId: literalPrefixPath,
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 6,
          customTitle: null,
          color: null
        },
        {
          id: 't7',
          kind: 'editor',
          entityId: '/unmatched/file.ts',
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 7,
          customTitle: null,
          color: null
        },
        {
          id: 'term-1',
          kind: 'terminal',
          entityId: 'term-1',
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          createdAt: 8,
          customTitle: null,
          color: null,
          terminal: {
            root: { type: 'leaf', leafId: 'leaf-1' },
            panes: [{ leafId: 'leaf-1', ptyId: 'pty-1', terminalHandle: 'h-1' }]
          }
        }
      ],
      editorFiles: [
        { filePath: sharedPath, relativePath: 'shared.ts', language: 'typescript' },
        {
          filePath: sharedPath,
          relativePath: 'shared.ts',
          runtimeEnvironmentId: 'remote-a',
          language: 'typescript'
        },
        { filePath: winPath, relativePath: 'a b.ts', language: 'typescript' },
        { filePath: unicodePath, relativePath: '파일.ts', language: 'typescript' },
        { filePath: literalPrefixPath, relativePath: literalPrefixPath, language: 'typescript' },
        // Bare filePath matching another record's owned ID checks owned-over-bare priority.
        { filePath: ownedWin, relativePath: ownedWin, language: 'typescript' }
      ],
      browserTabs: []
    }

    const resolve = createDesktopEditorEntityIdResolver(layout, envId)
    const probes = [
      ...layout.tabs.filter((tab) => tab.kind === 'editor').map((tab) => tab.entityId),
      ownedWin,
      ownedEditorFileId(literalPrefixPath, worktreeId, undefined),
      ownedEditorFileId('/missing.ts', worktreeId, undefined),
      'editor:unknown:id'
    ]

    for (const id of probes) {
      const expected = legacyDesktopEditorEntityId(id, layout, envId)
      expect(desktopEditorEntityId(id, layout, envId)).toBe(expected)
      expect(resolve(id)).toBe(expected)
    }

    const translated = serverLayoutForDesktop(layout, envId)
    for (const tab of layout.tabs) {
      if (tab.kind !== 'editor') {
        continue
      }
      const translatedTab = translated.tabs.find((candidate) => candidate.id === tab.id)
      expect(translatedTab?.entityId).toBe(legacyDesktopEditorEntityId(tab.entityId, layout, envId))
    }

    expect(serverEditorFileId(sharedPath, worktreeId, layout.editorFiles)).toBe(sharedPath)
    expect(serverEditorFileId(ownedSharedRemote, worktreeId, layout.editorFiles)).toBe(
      ownedSharedLocal
    )
  })

  it('rekeys edit and writable unstaged diff drafts under separate mode keys while preserving empty drafts and handoff metadata', () => {
    const envId = 'env-draft-1'
    const worktreeId = 'repo::/srv/wt'
    const editPath = '/srv/wt/main.ts'
    const diffPath = '/srv/wt/unstaged.ts'
    const editServerKey = editorFileKey({ filePath: editPath })
    const diffServerKey = editorDiffDraftKey({ filePath: diffPath })
    const layout: PublishedWorkspaceLayout = {
      worktreeId,
      groups: [{ id: 'g1', tabIds: ['tab-edit', 'tab-diff'] }],
      tabs: [
        {
          id: 'tab-edit',
          kind: 'editor',
          entityId: editPath,
          executionHostId: 'local',
          createdAt: 1,
          customTitle: null,
          color: null
        },
        {
          id: 'tab-diff',
          kind: 'diff',
          entityId: `diff:${worktreeId}:unstaged:${diffPath}`,
          executionHostId: 'local',
          createdAt: 2,
          customTitle: null,
          color: null,
          editorView: {
            view: { mode: 'diff', diffSource: 'unstaged' },
            file: {
              worktreeId,
              filePath: diffPath,
              relativePath: 'unstaged.ts',
              language: 'typescript'
            }
          }
        }
      ],
      editorFiles: [{ filePath: editPath, relativePath: 'main.ts', language: 'typescript' }],
      editorDrafts: {
        [editServerKey]: {
          dirtyDraftContent: '',
          lastKnownDiskSignature: 'sig-empty',
          handoffToken: 'tok-edit'
        },
        [diffServerKey]: {
          dirtyDraftContent: 'diff-edit',
          lastKnownDiskSignature: 'sig-diff',
          handoffToken: 'tok-diff'
        }
      },
      browserTabs: []
    }

    const translated = serverLayoutForDesktop(layout, envId)
    const editDesktopKey = editorFileKey({ filePath: editPath, runtimeEnvironmentId: envId })
    const diffDesktopKey = editorDiffDraftKey({ filePath: diffPath, runtimeEnvironmentId: envId })
    expect(translated.editorDrafts).toEqual({
      [editDesktopKey]: {
        dirtyDraftContent: '',
        lastKnownDiskSignature: 'sig-empty',
        handoffToken: 'tok-edit'
      },
      [diffDesktopKey]: {
        dirtyDraftContent: 'diff-edit',
        lastKnownDiskSignature: 'sig-diff',
        handoffToken: 'tok-diff'
      }
    })
    // Re-translating an already desktop-keyed draft map is idempotent.
    expect(serverLayoutForDesktop(translated, envId).editorDrafts).toEqual(translated.editorDrafts)
  })
})
