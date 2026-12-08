import type React from 'react'
import { useAppStore } from '@/store/index'
import type { DirEntry } from '../../../../shared/file-listing/directory-entry'
import { defineFixture } from '../../component-fixtures/component-fixture'
import { stubBots } from '../../component-fixtures/fixture-bots'
import { AuxiliaryWorkbenchRoot } from './AuxiliaryWorkbenchRoot'

const REPO_ID = 'preview-orca'
const WT_PATH = '/preview/orca'
const WT = `${REPO_ID}::${WT_PATH}`

const MOCK_TREE: Record<string, DirEntry[]> = {
  [WT_PATH]: [
    { name: 'docs', isDirectory: true, isSymlink: false },
    { name: 'src', isDirectory: true, isSymlink: false },
    { name: 'electron.vite.config.ts', isDirectory: false, isSymlink: false },
    { name: 'package.json', isDirectory: false, isSymlink: false }
  ],
  [`${WT_PATH}/src`]: [
    { name: 'AuxiliaryWorkbenchRoot.tsx', isDirectory: false, isSymlink: false },
    { name: 'auxiliary-main.tsx', isDirectory: false, isSymlink: false },
    { name: 'workspace-context-sync.ts', isDirectory: false, isSymlink: false }
  ]
}

const ARCH_DOC_PATH = `${WT_PATH}/docs/MULTI-WINDOW-ARCHITECTURE.md`
const ROOT_TSX_PATH = `${WT_PATH}/src/AuxiliaryWorkbenchRoot.tsx`

const MOCK_FILES: Record<string, string> = {
  [ARCH_DOC_PATH]: [
    '# Auxiliary Workbench Window',
    '',
    'Detached right-sidebar surfaces run inside `auxiliary.html` with a local editor deck and explicit **Follow / Pin** workspace binding.',
    '',
    '- **Follow** tracks the primary window active workspace automatically.',
    '- **Pin** locks this window to a specific workspace and execution host for side-by-side comparison.'
  ].join('\n'),
  [ROOT_TSX_PATH]: 'export function AuxiliaryWorkbenchRoot() { return null }\n'
}

function MockDesktopWindowControls(): React.JSX.Element {
  return (
    <div className="flex h-full flex-row items-center">
      <button type="button" className="window-controls-btn" aria-label="Minimize">
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M0 5h10v1H0z" fill="currentColor" />
        </svg>
      </button>
      <button type="button" className="window-controls-btn" aria-label="Maximize">
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M0 0v10h10V0H0zm9 9H1V1h8v8z" fill="currentColor" />
        </svg>
      </button>
      <button
        type="button"
        className="window-controls-btn window-controls-close"
        aria-label="Close"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M1 0L0 1l4 4-4 4 1 1 4-4 4 4 1-1-4-4 4-4-1-1-4 4-4-4z" fill="currentColor" />
        </svg>
      </button>
    </div>
  )
}

function installFixtureFilesystemStubs(): void {
  const currentSettings = useAppStore.getState().settings
  if (currentSettings) {
    useAppStore.setState({ settings: { ...currentSettings, uiLanguage: 'en' } })
  }
  stubBots([])
  window.api.fs.readDir = async ({ dirPath }) => MOCK_TREE[dirPath] ?? []
  window.api.fs.listMarkdownDocuments = async () => []
  window.api.fs.stat = async ({ filePath }) => {
    const isDirectory = filePath === WT_PATH || Object.hasOwn(MOCK_TREE, filePath)
    const content = MOCK_FILES[filePath] ?? ''
    return {
      size: content.length,
      mtime: 1_700_000_000_000,
      isDirectory
    }
  }
  window.api.fs.readFile = async ({ filePath }) => ({
    content: MOCK_FILES[filePath] ?? '',
    isBinary: false
  })
}

const baseStore = {
  repos: [
    {
      id: REPO_ID,
      path: WT_PATH,
      displayName: 'orca',
      badgeColor: '',
      addedAt: 1
    }
  ],
  worktreesByRepo: {
    [REPO_ID]: [
      {
        id: WT,
        repoId: REPO_ID,
        path: WT_PATH,
        displayName: 'orca',
        branch: 'feat/multi-window-workbench',
        head: 'a1b2c3d',
        isBare: false,
        isMainWorktree: false,
        comment: '',
        linkedIssue: null,
        linkedPR: null,
        linkedLinearIssue: null,
        isArchived: false,
        isUnread: false,
        isPinned: false,
        sortOrder: 0,
        lastActivityAt: 1
      }
    ]
  },
  activeRepoId: REPO_ID,
  activeWorktreeId: WT,
  activeWorkspaceExecutionHostId: null,
  workspaceSessionReady: true,
  hydrationSucceeded: true,
  persistedUIReady: true,
  rightSidebarOpen: true,
  rightSidebarTab: 'explorer' as const,
  rightSidebarExplorerView: 'files' as const,
  rightSidebarWidth: 320,
  expandedDirs: { [WT]: new Set([`${WT_PATH}/src`]) },
  openFiles: [],
  activeFileId: null,
  unifiedTabsByWorktree: { [WT]: [] },
  groupsByWorktree: {},
  layoutByWorktree: {},
  activeGroupIdByWorktree: {}
}

async function waitForSelector(frame: HTMLElement, selector: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (frame.querySelector(selector)) {
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  await new Promise((resolve) => setTimeout(resolve, 100))
}

function AuxiliaryWindowShell({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex h-[540px] w-full flex-col overflow-hidden rounded-md border border-border bg-background shadow-sm">
      {children}
    </div>
  )
}

export const narrowDetachedSidebarFollow = defineFixture({
  width: 480,
  store: {
    ...baseStore,
    rightSidebarWidth: 480
  },
  setup: () => {
    installFixtureFilesystemStubs()
  },
  render: () => (
    <AuxiliaryWindowShell>
      <AuxiliaryWorkbenchRoot
        slotKey="right-sidebar"
        surfaceKind="right-sidebar"
        bindingOverride={{ mode: 'follow' }}
        platform="win32"
        trailingControls={<MockDesktopWindowControls />}
        skipRuntimeServices
      />
    </AuxiliaryWindowShell>
  ),
  interact: async (frame) => {
    await waitForSelector(frame, '[data-right-sidebar-panel] [role="treeitem"]')
  }
})

export const widenedDetachedSidebarAfterFileClose = defineFixture({
  width: 1120,
  store: {
    ...baseStore,
    rightSidebarWidth: 360
  },
  setup: () => {
    installFixtureFilesystemStubs()
  },
  render: () => (
    <AuxiliaryWindowShell>
      <AuxiliaryWorkbenchRoot
        slotKey="right-sidebar"
        surfaceKind="right-sidebar"
        bindingOverride={{
          mode: 'pin',
          worktreeId: WT,
          executionHostId: null
        }}
        platform="win32"
        trailingControls={<MockDesktopWindowControls />}
        skipRuntimeServices
      />
    </AuxiliaryWindowShell>
  ),
  interact: async (frame) => {
    await waitForSelector(frame, '[data-right-sidebar-panel] [role="treeitem"]')
  }
})

export const expandedPinnedWorkbenchWithEditorDeck = defineFixture({
  width: 1120,
  store: {
    ...baseStore,
    openFiles: [
      {
        id: ARCH_DOC_PATH,
        filePath: ARCH_DOC_PATH,
        relativePath: 'docs/MULTI-WINDOW-ARCHITECTURE.md',
        worktreeId: WT,
        language: 'markdown',
        isDirty: false,
        mode: 'edit' as const
      },
      {
        id: ROOT_TSX_PATH,
        filePath: ROOT_TSX_PATH,
        relativePath: 'src/AuxiliaryWorkbenchRoot.tsx',
        worktreeId: WT,
        language: 'typescriptreact',
        isDirty: true,
        mode: 'edit' as const
      }
    ],
    activeFileId: ARCH_DOC_PATH,
    activeFileIdByWorktree: { [WT]: ARCH_DOC_PATH }
  },
  setup: () => {
    installFixtureFilesystemStubs()
    const state = useAppStore.getState()
    state.createUnifiedTab(WT, 'editor', {
      entityId: ROOT_TSX_PATH,
      label: 'AuxiliaryWorkbenchRoot.tsx'
    })
    state.createUnifiedTab(WT, 'editor', {
      entityId: ARCH_DOC_PATH,
      label: 'MULTI-WINDOW-ARCHITECTURE.md'
    })
  },
  render: () => (
    <AuxiliaryWindowShell>
      <AuxiliaryWorkbenchRoot
        slotKey="right-sidebar"
        surfaceKind="right-sidebar"
        bindingOverride={{
          mode: 'pin',
          worktreeId: WT,
          executionHostId: null
        }}
        platform="win32"
        trailingControls={<MockDesktopWindowControls />}
        skipRuntimeServices
      />
    </AuxiliaryWindowShell>
  ),
  interact: async (frame) => {
    await waitForSelector(frame, '[data-testid="auxiliary-editor-deck"] h1')
    await waitForSelector(frame, '[data-right-sidebar-panel] [role="treeitem"]')
  }
})

export const collapsedSidebarRecoveryState = defineFixture({
  width: 560,
  store: {
    ...baseStore,
    rightSidebarOpen: false
  },
  setup: () => {
    installFixtureFilesystemStubs()
  },
  render: () => (
    <AuxiliaryWindowShell>
      <AuxiliaryWorkbenchRoot
        slotKey="right-sidebar"
        surfaceKind="right-sidebar"
        bindingOverride={{ mode: 'follow' }}
        platform="win32"
        trailingControls={<MockDesktopWindowControls />}
        skipRuntimeServices
      />
    </AuxiliaryWindowShell>
  )
})
