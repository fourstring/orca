import { describe, expect, it } from 'vitest'
import { workspaceSessionStateSchema } from '../workspace-session/workspace-session-schema'
import {
  encodeAuxiliaryEditorDeckRecord,
  toAuxiliaryHydrateEditorPayload,
  toAuxiliaryHydrateTabsPayload,
  type AuxiliaryEditorDeckRecord,
  type AuxiliaryEditorDeckSnapshot
} from './auxiliary-editor-deck-types'

const WORKSPACE = 'repo-1::/repo'

describe('auxiliary-editor-deck-types', () => {
  it('encodes edit files with dirty drafts and split tab groups while dropping transient items', () => {
    const snapshot: AuxiliaryEditorDeckSnapshot = {
      openFiles: [
        {
          id: '/repo/src/app.ts',
          filePath: '/repo/src/app.ts',
          relativePath: 'src/app.ts',
          worktreeId: WORKSPACE,
          language: 'typescript',
          mode: 'edit',
          isDirty: true,
          lastKnownDiskSignature: 'sig-app-1'
        },
        {
          id: '/repo/src/helper.ts',
          filePath: '/repo/src/helper.ts',
          relativePath: 'src/helper.ts',
          worktreeId: WORKSPACE,
          language: 'typescript',
          mode: 'edit',
          isDirty: false
        },
        {
          id: 'diff:/repo/src/changed.ts',
          filePath: '/repo/src/changed.ts',
          relativePath: 'src/changed.ts',
          worktreeId: WORKSPACE,
          language: 'typescript',
          mode: 'diff',
          isDirty: true,
          lastKnownDiskSignature: 'sig-diff-ignored'
        },
        {
          id: 'conflict:/repo/src/conflict.ts',
          filePath: '/repo/src/conflict.ts',
          relativePath: 'src/conflict.ts',
          worktreeId: WORKSPACE,
          language: 'typescript',
          mode: 'conflict-review',
          isDirty: false
        }
      ],
      editorDrafts: {
        '/repo/src/app.ts': 'unsaved code',
        'diff:/repo/src/changed.ts': 'transient diff draft'
      },
      activeFileIdByWorktree: {
        [WORKSPACE]: '/repo/src/app.ts'
      },
      unifiedTabsByWorktree: {
        [WORKSPACE]: [
          {
            id: 'tab-app',
            entityId: '/repo/src/app.ts',
            groupId: 'group-1',
            worktreeId: WORKSPACE,
            contentType: 'editor',
            label: 'app.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 100
          },
          {
            id: 'tab-diff',
            entityId: 'diff:/repo/src/changed.ts',
            groupId: 'group-1',
            worktreeId: WORKSPACE,
            contentType: 'diff',
            label: 'changed.ts',
            customLabel: null,
            color: null,
            sortOrder: 1,
            createdAt: 101
          },
          {
            id: 'tab-terminal',
            entityId: 'term-1',
            groupId: 'group-1',
            worktreeId: WORKSPACE,
            contentType: 'terminal',
            label: 'Terminal',
            customLabel: null,
            color: null,
            sortOrder: 2,
            createdAt: 102
          },
          {
            id: 'tab-helper',
            entityId: '/repo/src/helper.ts',
            groupId: 'group-2',
            worktreeId: WORKSPACE,
            contentType: 'editor',
            label: 'helper.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 103
          },
          {
            id: 'tab-browser',
            entityId: 'browser-1',
            groupId: 'group-2',
            worktreeId: WORKSPACE,
            contentType: 'browser',
            label: 'Browser',
            customLabel: null,
            color: null,
            sortOrder: 1,
            createdAt: 104
          }
        ]
      },
      groupsByWorktree: {
        [WORKSPACE]: [
          {
            id: 'group-1',
            worktreeId: WORKSPACE,
            activeTabId: 'tab-diff',
            tabOrder: ['tab-app', 'tab-diff', 'tab-terminal'],
            recentTabIds: ['tab-app', 'tab-diff']
          },
          {
            id: 'group-2',
            worktreeId: WORKSPACE,
            activeTabId: 'tab-helper',
            tabOrder: ['tab-helper', 'tab-browser']
          }
        ]
      },
      layoutByWorktree: {
        [WORKSPACE]: {
          type: 'split',
          direction: 'horizontal',
          first: { type: 'leaf', groupId: 'group-1' },
          second: { type: 'leaf', groupId: 'group-2' },
          ratio: 0.6
        }
      },
      activeGroupIdByWorktree: {
        [WORKSPACE]: 'group-2'
      },
      activeTabIdByWorktree: {
        [WORKSPACE]: 'tab-app'
      }
    }

    expect(encodeAuxiliaryEditorDeckRecord(snapshot)).toEqual({
      deckOpenFilesByWorkspace: {
        [WORKSPACE]: [
          {
            filePath: '/repo/src/app.ts',
            relativePath: 'src/app.ts',
            worktreeId: WORKSPACE,
            language: 'typescript',
            dirtyDraftContent: 'unsaved code',
            lastKnownDiskSignature: 'sig-app-1'
          },
          {
            filePath: '/repo/src/helper.ts',
            relativePath: 'src/helper.ts',
            worktreeId: WORKSPACE,
            language: 'typescript'
          }
        ]
      },
      deckActiveFileByWorkspace: {
        [WORKSPACE]: '/repo/src/app.ts'
      },
      deckTabsByWorkspace: {
        [WORKSPACE]: [
          {
            id: 'tab-app',
            entityId: '/repo/src/app.ts',
            groupId: 'group-1',
            worktreeId: WORKSPACE,
            contentType: 'editor',
            label: 'app.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 100
          },
          {
            id: 'tab-helper',
            entityId: '/repo/src/helper.ts',
            groupId: 'group-2',
            worktreeId: WORKSPACE,
            contentType: 'editor',
            label: 'helper.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 103
          }
        ]
      },
      deckGroupsByWorkspace: {
        [WORKSPACE]: [
          {
            id: 'group-1',
            worktreeId: WORKSPACE,
            activeTabId: 'tab-app',
            tabOrder: ['tab-app'],
            recentTabIds: ['tab-app']
          },
          {
            id: 'group-2',
            worktreeId: WORKSPACE,
            activeTabId: 'tab-helper',
            tabOrder: ['tab-helper']
          }
        ]
      },
      deckLayoutsByWorkspace: {
        [WORKSPACE]: {
          type: 'split',
          direction: 'horizontal',
          first: { type: 'leaf', groupId: 'group-1' },
          second: { type: 'leaf', groupId: 'group-2' },
          ratio: 0.6
        }
      },
      deckActiveGroupByWorkspace: {
        [WORKSPACE]: 'group-2'
      },
      deckActiveTabByWorkspace: {
        [WORKSPACE]: 'tab-app'
      }
    })
  })

  it('collapses a split group that contained only transient diff tabs', () => {
    const snapshot: AuxiliaryEditorDeckSnapshot = {
      openFiles: [
        {
          id: '/repo/src/app.ts',
          filePath: '/repo/src/app.ts',
          relativePath: 'src/app.ts',
          worktreeId: WORKSPACE,
          language: 'typescript',
          mode: 'edit',
          isDirty: false
        },
        {
          id: 'diff:/repo/src/only-diff.ts',
          filePath: '/repo/src/only-diff.ts',
          relativePath: 'src/only-diff.ts',
          worktreeId: WORKSPACE,
          language: 'typescript',
          mode: 'diff',
          isDirty: false
        }
      ],
      activeFileIdByWorktree: {
        [WORKSPACE]: 'diff:/repo/src/only-diff.ts'
      },
      unifiedTabsByWorktree: {
        [WORKSPACE]: [
          {
            id: 'tab-app',
            entityId: '/repo/src/app.ts',
            groupId: 'group-1',
            worktreeId: WORKSPACE,
            contentType: 'editor',
            label: 'app.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 100
          },
          {
            id: 'tab-diff',
            entityId: 'diff:/repo/src/only-diff.ts',
            groupId: 'group-diff',
            worktreeId: WORKSPACE,
            contentType: 'diff',
            label: 'only-diff.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 101
          }
        ]
      },
      groupsByWorktree: {
        [WORKSPACE]: [
          {
            id: 'group-1',
            worktreeId: WORKSPACE,
            activeTabId: 'tab-app',
            tabOrder: ['tab-app']
          },
          {
            id: 'group-diff',
            worktreeId: WORKSPACE,
            activeTabId: 'tab-diff',
            tabOrder: ['tab-diff']
          }
        ]
      },
      layoutByWorktree: {
        [WORKSPACE]: {
          type: 'split',
          direction: 'vertical',
          first: { type: 'leaf', groupId: 'group-1' },
          second: { type: 'leaf', groupId: 'group-diff' }
        }
      },
      activeGroupIdByWorktree: {
        [WORKSPACE]: 'group-diff'
      }
    }

    expect(encodeAuxiliaryEditorDeckRecord(snapshot)).toEqual({
      deckOpenFilesByWorkspace: {
        [WORKSPACE]: [
          {
            filePath: '/repo/src/app.ts',
            relativePath: 'src/app.ts',
            worktreeId: WORKSPACE,
            language: 'typescript'
          }
        ]
      },
      deckActiveFileByWorkspace: {},
      deckTabsByWorkspace: {
        [WORKSPACE]: [
          {
            id: 'tab-app',
            entityId: '/repo/src/app.ts',
            groupId: 'group-1',
            worktreeId: WORKSPACE,
            contentType: 'editor',
            label: 'app.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 100
          }
        ]
      },
      deckGroupsByWorkspace: {
        [WORKSPACE]: [
          {
            id: 'group-1',
            worktreeId: WORKSPACE,
            activeTabId: 'tab-app',
            tabOrder: ['tab-app']
          }
        ]
      },
      deckLayoutsByWorkspace: {
        [WORKSPACE]: {
          type: 'leaf',
          groupId: 'group-1'
        }
      },
      deckActiveGroupByWorkspace: {
        [WORKSPACE]: 'group-1'
      }
    })
  })

  it('constructs exact hydration payloads for hydrateTabsSession and hydrateEditorSession', () => {
    const deck: AuxiliaryEditorDeckRecord = {
      deckOpenFilesByWorkspace: {
        [WORKSPACE]: [
          {
            filePath: '/repo/src/app.ts',
            relativePath: 'src/app.ts',
            worktreeId: WORKSPACE,
            language: 'typescript',
            dirtyDraftContent: 'unsaved code',
            lastKnownDiskSignature: 'sig-app-1'
          }
        ]
      },
      deckActiveFileByWorkspace: {
        [WORKSPACE]: '/repo/src/app.ts'
      },
      deckTabsByWorkspace: {
        [WORKSPACE]: [
          {
            id: 'tab-app',
            entityId: '/repo/src/app.ts',
            groupId: 'group-1',
            worktreeId: WORKSPACE,
            contentType: 'editor',
            label: 'app.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 100
          }
        ]
      },
      deckGroupsByWorkspace: {
        [WORKSPACE]: [
          {
            id: 'group-1',
            worktreeId: WORKSPACE,
            activeTabId: 'tab-app',
            tabOrder: ['tab-app']
          }
        ]
      },
      deckLayoutsByWorkspace: {
        [WORKSPACE]: {
          type: 'leaf',
          groupId: 'group-1'
        }
      },
      deckActiveGroupByWorkspace: {
        [WORKSPACE]: 'group-1',
        'repo-2::/empty': null
      },
      deckActiveTabByWorkspace: {
        [WORKSPACE]: 'tab-app'
      }
    }

    expect(toAuxiliaryHydrateTabsPayload(deck)).toEqual({
      activeRepoId: null,
      activeWorktreeId: null,
      activeTabId: null,
      tabsByWorktree: {},
      terminalLayoutsByTabId: {},
      openFilesByWorktree: {
        [WORKSPACE]: [
          {
            filePath: '/repo/src/app.ts',
            relativePath: 'src/app.ts',
            worktreeId: WORKSPACE,
            language: 'typescript',
            dirtyDraftContent: 'unsaved code',
            lastKnownDiskSignature: 'sig-app-1'
          }
        ]
      },
      unifiedTabs: {
        [WORKSPACE]: [
          {
            id: 'tab-app',
            entityId: '/repo/src/app.ts',
            groupId: 'group-1',
            worktreeId: WORKSPACE,
            contentType: 'editor',
            label: 'app.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 100
          }
        ]
      },
      tabGroups: {
        [WORKSPACE]: [
          {
            id: 'group-1',
            worktreeId: WORKSPACE,
            activeTabId: 'tab-app',
            tabOrder: ['tab-app']
          }
        ]
      },
      tabGroupLayouts: {
        [WORKSPACE]: {
          type: 'leaf',
          groupId: 'group-1'
        }
      },
      activeGroupIdByWorktree: {
        [WORKSPACE]: 'group-1'
      },
      activeTabIdByWorktree: {
        [WORKSPACE]: 'tab-app'
      }
    })

    expect(toAuxiliaryHydrateEditorPayload(deck)).toEqual({
      activeRepoId: null,
      activeWorktreeId: null,
      activeTabId: null,
      tabsByWorktree: {},
      terminalLayoutsByTabId: {},
      openFilesByWorktree: {
        [WORKSPACE]: [
          {
            filePath: '/repo/src/app.ts',
            relativePath: 'src/app.ts',
            worktreeId: WORKSPACE,
            language: 'typescript',
            dirtyDraftContent: 'unsaved code',
            lastKnownDiskSignature: 'sig-app-1'
          }
        ]
      },
      activeFileIdByWorktree: {
        [WORKSPACE]: '/repo/src/app.ts'
      },
      unifiedTabs: {
        [WORKSPACE]: [
          {
            id: 'tab-app',
            entityId: '/repo/src/app.ts',
            groupId: 'group-1',
            worktreeId: WORKSPACE,
            contentType: 'editor',
            label: 'app.ts',
            customLabel: null,
            color: null,
            sortOrder: 0,
            createdAt: 100
          }
        ]
      },
      activeTabTypeByWorktree: {
        [WORKSPACE]: 'editor'
      }
    })
  })

  it('salvages valid auxiliary decks in workspaceSessionStateSchema while dropping malformed entries', () => {
    const parsed = workspaceSessionStateSchema.parse({
      activeRepoId: null,
      activeWorktreeId: null,
      activeTabId: null,
      tabsByWorktree: {},
      terminalLayoutsByTabId: {},
      auxiliaryEditorDecksBySlot: {
        'right-sidebar': {
          deckOpenFilesByWorkspace: {
            [WORKSPACE]: [
              {
                filePath: '/repo/src/app.ts',
                relativePath: 'src/app.ts',
                worktreeId: WORKSPACE,
                language: 'typescript',
                dirtyDraftContent: 'unsaved code',
                lastKnownDiskSignature: 'sig-app-1'
              },
              {
                filePath: 42
              }
            ]
          },
          deckActiveFileByWorkspace: {
            [WORKSPACE]: '/repo/src/app.ts',
            'bad-file': 99
          },
          deckTabsByWorkspace: {
            [WORKSPACE]: [
              {
                id: 'tab-app',
                entityId: '/repo/src/app.ts',
                groupId: 'group-1',
                worktreeId: WORKSPACE,
                contentType: 'editor',
                label: 'app.ts',
                customLabel: null,
                color: null,
                sortOrder: 0,
                createdAt: 100
              },
              { id: 'bad-tab' }
            ]
          },
          deckGroupsByWorkspace: {
            [WORKSPACE]: [
              {
                id: 'group-1',
                worktreeId: WORKSPACE,
                activeTabId: 'tab-app',
                tabOrder: ['tab-app']
              }
            ]
          },
          deckLayoutsByWorkspace: {
            [WORKSPACE]: { type: 'leaf', groupId: 'group-1' },
            'bad-layout': { type: 'split', direction: 'diagonal' }
          },
          deckActiveGroupByWorkspace: {
            [WORKSPACE]: 'group-1'
          }
        },
        'corrupt-slot': 'not-a-deck',
        '': {
          deckOpenFilesByWorkspace: {},
          deckActiveFileByWorkspace: {},
          deckTabsByWorkspace: {},
          deckGroupsByWorkspace: {},
          deckLayoutsByWorkspace: {},
          deckActiveGroupByWorkspace: {}
        }
      }
    })

    expect(parsed.auxiliaryEditorDecksBySlot).toEqual({
      'right-sidebar': {
        deckOpenFilesByWorkspace: {
          [WORKSPACE]: [
            {
              filePath: '/repo/src/app.ts',
              relativePath: 'src/app.ts',
              worktreeId: WORKSPACE,
              language: 'typescript',
              dirtyDraftContent: 'unsaved code',
              lastKnownDiskSignature: 'sig-app-1'
            }
          ]
        },
        deckActiveFileByWorkspace: {
          [WORKSPACE]: '/repo/src/app.ts'
        },
        deckTabsByWorkspace: {
          [WORKSPACE]: [
            {
              id: 'tab-app',
              entityId: '/repo/src/app.ts',
              groupId: 'group-1',
              worktreeId: WORKSPACE,
              contentType: 'editor',
              label: 'app.ts',
              customLabel: null,
              color: null,
              sortOrder: 0,
              createdAt: 100
            }
          ]
        },
        deckGroupsByWorkspace: {
          [WORKSPACE]: [
            {
              id: 'group-1',
              worktreeId: WORKSPACE,
              activeTabId: 'tab-app',
              tabOrder: ['tab-app']
            }
          ]
        },
        deckLayoutsByWorkspace: {
          [WORKSPACE]: { type: 'leaf', groupId: 'group-1' }
        },
        deckActiveGroupByWorkspace: {
          [WORKSPACE]: 'group-1'
        }
      }
    })

    const invalidTopLevel = workspaceSessionStateSchema.parse({
      activeRepoId: null,
      activeWorktreeId: null,
      activeTabId: null,
      tabsByWorktree: {},
      terminalLayoutsByTabId: {},
      auxiliaryEditorDecksBySlot: 'not-a-record'
    })
    expect(invalidTopLevel.auxiliaryEditorDecksBySlot).toBeUndefined()
  })
})
