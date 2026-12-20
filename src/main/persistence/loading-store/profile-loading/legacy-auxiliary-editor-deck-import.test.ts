import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaultPersistedState } from '../../../../shared/orca-profiles/constants'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import { ownedEditorFileId } from '../../../../shared/workspace-session/workspace-session-pane-ownership'
import { parseWorkspaceSessionSalvaging } from '../../../../shared/workspace-session/workspace-session-salvage'
import type { DetectedWorktreeListResult } from '../../../../shared/worktree/types'
import { dropWorkspacesTheListingInvalidates } from '../../restoring-sessions/invalid-workspace-layout-purge'
import { createProfileStateStore } from '../../profile-state/startup/profile-state-store-factory'
import { profileStateDatabaseFile } from '../../../../shared/orca-profiles/profile-state-storage-paths'
import {
  closeTestStores,
  createStore,
  makeRepo,
  readPersistedStateJson,
  testState,
  writeDataFile
} from '../../persistence-test-harness'
import {
  auxiliaryDraftRecoveryStatusPath,
  enqueueLegacyAuxiliaryDraftRecoveryExports,
  RECOVERED_AUXILIARY_DRAFTS_DIR
} from './legacy-auxiliary-draft-recovery-export'

vi.mock('electron', () => ({
  app: { getPath: () => testState.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(plaintext, 'utf-8'),
    decryptString: (ciphertext: Buffer) => ciphertext.toString('utf-8')
  }
}))

vi.mock('../../../telemetry/client', () => ({ track: vi.fn() }))

describe('0.6.0 auxiliaryEditorDecksBySlot one-shot raw-profile import (#01)', () => {
  beforeEach(() => {
    testState.dir = mkdtempSync(join(tmpdir(), 'orca-aux-deck-import-'))
  })

  afterEach(async () => {
    await closeTestStores()
    rmSync(testState.dir, { recursive: true, force: true })
  })

  it('preserves detached-only drafts, clean tabs, conflicting duplicate drafts, remote drafts, and unplaceable drafts byte-for-byte across load -> full save -> reload twice', async () => {
    const localRepo = makeRepo({ id: 'r1', path: '/repo/local' })
    const sshRepo = makeRepo({
      id: 'r-ssh',
      path: '/srv/remote-repo',
      connectionId: 'prod-box',
      executionHostId: 'ssh:prod-box'
    })
    const localWs = 'r1::/repo/local'
    const sshWs = 'r-ssh::/srv/remote-repo'
    const deadWs = 'deleted-repo::/gone/path'

    const detachedOnlyDraft = 'line1\r\nline2 — detached only UTF-8 🚀\r\n'
    const promotedDiffDraft = 'promoted dirty unstaged diff buffer\nexact bytes\n'
    const upgradedCleanDraft = 'auxiliary dirty wins over clean primary\n'
    const primaryConflictDraft = 'PRIMARY dirty draft bytes\nkeep intact\n'
    const auxConflictDraft = 'AUXILIARY conflicting dirty draft bytes\nnever drop\n'
    const remoteAuxOnlyDraft = 'remote SSH detached-only draft\n'
    const remotePrimaryConflictDraft = 'remote SSH primary dirty\n'
    const remoteAuxConflictDraft = 'remote SSH conflicting auxiliary dirty\n'
    const unplaceableDraft = 'unplaceable deregistered-repo dirty buffer\n'

    const defaults = getDefaultPersistedState(testState.dir)
    const legacy060Profile = {
      ...defaults,
      repos: [localRepo, sshRepo],
      workspaceSession: {
        ...defaults.workspaceSession,
        openFilesByWorktree: {
          [localWs]: [
            {
              filePath: '/repo/local/clean-primary.ts',
              relativePath: 'clean-primary.ts',
              worktreeId: localWs,
              language: 'typescript',
              isPreview: true
            },
            {
              filePath: '/repo/local/conflict.ts',
              relativePath: 'conflict.ts',
              worktreeId: localWs,
              language: 'typescript',
              dirtyDraftContent: primaryConflictDraft,
              lastKnownDiskSignature: 'sig-primary-conflict'
            }
          ]
        },
        unifiedTabs: {
          [localWs]: [
            {
              id: '/repo/local/clean-primary.ts',
              entityId: '/repo/local/clean-primary.ts',
              groupId: 'grp-main',
              worktreeId: localWs,
              contentType: 'editor',
              label: 'clean-primary.ts',
              customLabel: null,
              color: null,
              sortOrder: 0,
              createdAt: 10
            },
            {
              id: '/repo/local/conflict.ts',
              entityId: '/repo/local/conflict.ts',
              groupId: 'grp-main',
              worktreeId: localWs,
              contentType: 'editor',
              label: 'conflict.ts',
              customLabel: null,
              color: null,
              sortOrder: 1,
              createdAt: 11
            }
          ]
        },
        tabGroups: {
          [localWs]: [
            {
              id: 'grp-main',
              worktreeId: localWs,
              activeTabId: '/repo/local/conflict.ts',
              tabOrder: ['/repo/local/clean-primary.ts', '/repo/local/conflict.ts']
            }
          ]
        },
        tabGroupLayouts: {
          [localWs]: { type: 'leaf', groupId: 'grp-main' }
        },
        activeGroupIdByWorktree: { [localWs]: 'grp-main' },
        auxiliaryEditorDecksBySlot: {
          'aux-1': {
            deckOpenFilesByWorkspace: {
              [localWs]: [
                {
                  filePath: '/repo/local/detached-only.ts',
                  relativePath: 'detached-only.ts',
                  worktreeId: localWs,
                  language: 'typescript',
                  dirtyDraftContent: detachedOnlyDraft,
                  lastKnownDiskSignature: 'sig-detached-only'
                },
                {
                  filePath: '/repo/local/promoted-diff.ts',
                  relativePath: 'promoted-diff.ts',
                  worktreeId: localWs,
                  language: 'typescript',
                  dirtyDraftContent: promotedDiffDraft,
                  lastKnownDiskSignature: 'sig-promoted-diff'
                },
                {
                  filePath: '/repo/local/detached-clean.ts',
                  relativePath: 'detached-clean.ts',
                  worktreeId: localWs,
                  language: 'typescript'
                },
                {
                  filePath: '/repo/local/clean-primary.ts',
                  relativePath: 'clean-primary.ts',
                  worktreeId: localWs,
                  language: 'typescript',
                  dirtyDraftContent: upgradedCleanDraft,
                  lastKnownDiskSignature: 'sig-upgraded-clean'
                },
                {
                  filePath: '/repo/local/conflict.ts',
                  relativePath: 'conflict.ts',
                  worktreeId: localWs,
                  language: 'typescript',
                  dirtyDraftContent: auxConflictDraft,
                  lastKnownDiskSignature: 'sig-aux-conflict'
                }
              ],
              [sshWs]: [
                {
                  filePath: '/srv/remote-repo/remote-detached.ts',
                  relativePath: 'remote-detached.ts',
                  worktreeId: sshWs,
                  language: 'typescript',
                  dirtyDraftContent: remoteAuxOnlyDraft,
                  lastKnownDiskSignature: 'sig-remote-aux'
                },
                {
                  filePath: '/srv/remote-repo/remote-conflict.ts',
                  relativePath: 'remote-conflict.ts',
                  worktreeId: sshWs,
                  language: 'typescript',
                  dirtyDraftContent: remoteAuxConflictDraft,
                  lastKnownDiskSignature: 'sig-remote-aux-conflict'
                }
              ],
              [deadWs]: [
                {
                  filePath: '/gone/path/orphan.md',
                  relativePath: 'orphan.md',
                  worktreeId: deadWs,
                  language: 'markdown',
                  dirtyDraftContent: unplaceableDraft,
                  lastKnownDiskSignature: 'sig-dead-ws'
                }
              ]
            },
            deckActiveFileByWorkspace: { [localWs]: '/repo/local/detached-only.ts' },
            deckTabsByWorkspace: {
              [localWs]: [
                {
                  id: 'aux-tab-detached',
                  entityId: '/repo/local/detached-only.ts',
                  groupId: 'aux-grp',
                  worktreeId: localWs,
                  contentType: 'editor',
                  label: 'detached-only.ts',
                  customLabel: null,
                  color: null,
                  sortOrder: 0,
                  createdAt: 20
                }
              ]
            },
            deckGroupsByWorkspace: {},
            deckLayoutsByWorkspace: {},
            deckActiveGroupByWorkspace: {}
          }
        }
      },
      workspaceSessionsByHostId: {
        'ssh:prod-box': {
          ...defaults.workspaceSession,
          openFilesByWorktree: {
            [sshWs]: [
              {
                filePath: '/srv/remote-repo/remote-conflict.ts',
                relativePath: 'remote-conflict.ts',
                worktreeId: sshWs,
                language: 'typescript',
                dirtyDraftContent: remotePrimaryConflictDraft,
                lastKnownDiskSignature: 'sig-remote-primary'
              }
            ]
          }
        }
      }
    }

    writeDataFile(legacy060Profile)

    // Load #1 -> wait for async recovery exports -> full save.
    const store1 = createStore()
    await store1.waitForPendingWrite()
    store1.flushOrThrow()

    const rawAfterSave1 = readPersistedStateJson()
    expect(rawAfterSave1).not.toContain('auxiliaryEditorDecksBySlot')

    const assertImportedState = (store: ReturnType<typeof createStore>) => {
      const local = store.getWorkspaceSession()
      const localFiles = local.openFilesByWorktree?.[localWs] ?? []
      expect(localFiles.find((f) => f.filePath === '/repo/local/detached-only.ts')).toMatchObject({
        dirtyDraftContent: detachedOnlyDraft,
        lastKnownDiskSignature: 'sig-detached-only'
      })
      expect(localFiles.find((f) => f.filePath === '/repo/local/promoted-diff.ts')).toMatchObject({
        dirtyDraftContent: promotedDiffDraft,
        lastKnownDiskSignature: 'sig-promoted-diff'
      })
      expect(localFiles.find((f) => f.filePath === '/repo/local/detached-clean.ts')).toMatchObject({
        filePath: '/repo/local/detached-clean.ts',
        relativePath: 'detached-clean.ts'
      })
      expect(
        localFiles.find((f) => f.filePath === '/repo/local/detached-clean.ts')?.dirtyDraftContent
      ).toBeUndefined()
      expect(localFiles.find((f) => f.filePath === '/repo/local/clean-primary.ts')).toMatchObject({
        dirtyDraftContent: upgradedCleanDraft,
        lastKnownDiskSignature: 'sig-upgraded-clean'
      })
      expect(localFiles.find((f) => f.filePath === '/repo/local/conflict.ts')).toMatchObject({
        dirtyDraftContent: primaryConflictDraft,
        lastKnownDiskSignature: 'sig-primary-conflict'
      })
      const localRecoveredConflict = localFiles.find(
        (f) => f.dirtyDraftContent === auxConflictDraft && f.filePath !== '/repo/local/conflict.ts'
      )
      expect(localRecoveredConflict).toMatchObject({
        isUntitled: true,
        deleteUntouchedOnClose: false,
        lastKnownDiskSignature: 'sig-aux-conflict'
      })
      expect(readFileSync(localRecoveredConflict!.filePath, 'utf8')).toBe(auxConflictDraft)
      expect(
        JSON.parse(readFileSync(`${localRecoveredConflict!.filePath}.meta.json`, 'utf8'))
      ).toMatchObject({
        reason: 'conflicting-draft',
        slotKey: 'aux-1',
        originalFilePath: '/repo/local/conflict.ts',
        lastKnownDiskSignature: 'sig-aux-conflict'
      })

      // Remote SSH partition preserves primary conflict + imports remote aux-only draft.
      const sshSession = store.getWorkspaceSession('ssh:prod-box')
      const sshFiles = sshSession.openFilesByWorktree?.[sshWs] ?? []
      expect(
        sshFiles.find((f) => f.filePath === '/srv/remote-repo/remote-detached.ts')
      ).toMatchObject({
        dirtyDraftContent: remoteAuxOnlyDraft,
        lastKnownDiskSignature: 'sig-remote-aux'
      })
      expect(
        sshFiles.find((f) => f.filePath === '/srv/remote-repo/remote-conflict.ts')
      ).toMatchObject({
        dirtyDraftContent: remotePrimaryConflictDraft,
        lastKnownDiskSignature: 'sig-remote-primary'
      })

      // Floating recovery bucket holds remote conflicting draft and unplaceable deregistered-repo draft.
      const floatingFiles = local.openFilesByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID] ?? []
      const remoteRecovered = floatingFiles.find(
        (f) => f.dirtyDraftContent === remoteAuxConflictDraft
      )
      expect(remoteRecovered).toMatchObject({
        isUntitled: true,
        deleteUntouchedOnClose: false,
        lastKnownDiskSignature: 'sig-remote-aux-conflict'
      })
      expect(readFileSync(remoteRecovered!.filePath, 'utf8')).toBe(remoteAuxConflictDraft)

      const unplaceableRecovered = floatingFiles.find(
        (f) => f.dirtyDraftContent === unplaceableDraft
      )
      expect(unplaceableRecovered).toMatchObject({
        isUntitled: true,
        deleteUntouchedOnClose: false,
        lastKnownDiskSignature: 'sig-dead-ws'
      })
      expect(readFileSync(unplaceableRecovered!.filePath, 'utf8')).toBe(unplaceableDraft)
    }

    assertImportedState(store1)
    await closeTestStores()

    // Reload #1 -> verify schema salvage with 0 drops and simulate full session replacement save.
    const store2 = createStore()
    assertImportedState(store2)
    const localSession2 = store2.getWorkspaceSession()
    const salvagedLocal = parseWorkspaceSessionSalvaging(localSession2)
    expect(salvagedLocal.ok).toBe(true)
    if (!salvagedLocal.ok) {
      throw new Error(salvagedLocal.error)
    }
    expect(salvagedLocal.droppedCount).toBe(0)
    expect(localSession2.unifiedTabs?.[localWs]?.length).toBeGreaterThanOrEqual(6)
    expect(
      localSession2.unifiedTabs?.[FLOATING_TERMINAL_WORKTREE_ID]?.length
    ).toBeGreaterThanOrEqual(2)
    store2.setWorkspaceSession(salvagedLocal.value)
    store2.setWorkspaceSession(store2.getWorkspaceSession('ssh:prod-box'), 'ssh:prod-box')
    store2.flushOrThrow()
    await closeTestStores()

    // Reload #2 -> verify every single draft survives a second full replacement save + reload byte-for-byte.
    const store3 = createStore()
    assertImportedState(store3)

    // Explicit recovery status manifest records every exported raw dirty payload as completed.
    const statusJson = JSON.parse(
      readFileSync(auxiliaryDraftRecoveryStatusPath(join(testState.dir, 'orca-data.json')), 'utf8')
    )
    expect(statusJson).toMatchObject({ version: 1, status: 'completed' })
    expect(statusJson.entries.length).toBeGreaterThanOrEqual(7)
  })

  it('exports & rescues vanished secondary checkout drafts before authoritative listing purge, repairs invalid primary (language:null), handles missing-path drafts, isolates cross-SSH collisions, and preserves folder tab placement across double restart', async () => {
    const repo = makeRepo({ id: 'gitA', path: '/work/main' })
    const mainWs = 'gitA::/work/main'
    const vanishedWs = 'gitA::/work/vanished'
    const folderWs = 'folder:f-root'

    const vanishedDraft = 'offline vanished secondary checkout draft\nnever drop\n'
    const repairedPrimaryDraft = 'aux draft merged onto primary with language:null\n'
    const missingPathDraft = 'dirty draft with missing filePath\n'
    const sshBDraft = 'dirty draft from external SSH target B\n'
    const folderPlacedDraft = 'child worktree file placed in parent folder tab\n'

    const defaults = getDefaultPersistedState(testState.dir)
    const legacyProfile = {
      ...defaults,
      repos: [repo],
      folderWorkspaces: [
        {
          id: 'f-root',
          name: 'Root Folder',
          path: '/work',
          connectionId: null,
          executionHostId: 'local'
        }
      ],
      workspaceSession: {
        ...defaults.workspaceSession,
        openFilesByWorktree: {
          [FLOATING_TERMINAL_WORKTREE_ID]: [
            {
              filePath: '/tmp/invalid-primary.ts',
              relativePath: 'invalid-primary.ts',
              worktreeId: FLOATING_TERMINAL_WORKTREE_ID,
              language: null
            },
            {
              filePath: '/tmp/a',
              relativePath: 'a',
              worktreeId: FLOATING_TERMINAL_WORKTREE_ID,
              language: 'plaintext',
              externalSshTargetId: 'ssh-target-A'
            }
          ]
        },
        unifiedTabs: {
          [mainWs]: [],
          [folderWs]: []
        },
        tabGroups: {
          [mainWs]: [],
          [folderWs]: []
        },
        auxiliaryEditorDecksBySlot: {
          'aux-1': {
            deckOpenFilesByWorkspace: {
              [vanishedWs]: [
                {
                  filePath: '/work/vanished/feature.ts',
                  relativePath: 'feature.ts',
                  worktreeId: vanishedWs,
                  language: 'typescript',
                  dirtyDraftContent: vanishedDraft,
                  lastKnownDiskSignature: 'sig-vanished'
                }
              ],
              [FLOATING_TERMINAL_WORKTREE_ID]: [
                {
                  filePath: '/tmp/invalid-primary.ts',
                  relativePath: 'invalid-primary.ts',
                  worktreeId: FLOATING_TERMINAL_WORKTREE_ID,
                  language: 'typescript',
                  dirtyDraftContent: repairedPrimaryDraft,
                  lastKnownDiskSignature: 'sig-repaired'
                },
                {
                  filePath: '',
                  relativePath: '',
                  worktreeId: FLOATING_TERMINAL_WORKTREE_ID,
                  language: 'plaintext',
                  dirtyDraftContent: missingPathDraft
                },
                {
                  filePath: '/tmp/a',
                  relativePath: 'a',
                  worktreeId: FLOATING_TERMINAL_WORKTREE_ID,
                  language: 'plaintext',
                  externalSshTargetId: 'ssh-target-B',
                  dirtyDraftContent: sshBDraft
                }
              ],
              [mainWs]: [
                {
                  filePath: '/work/main/placed-in-folder.ts',
                  relativePath: 'placed-in-folder.ts',
                  worktreeId: mainWs,
                  language: 'typescript',
                  dirtyDraftContent: folderPlacedDraft
                }
              ]
            },
            deckTabsByWorkspace: {
              [folderWs]: [
                {
                  id: 'folder-placed-tab',
                  entityId: ownedEditorFileId('/work/main/placed-in-folder.ts', mainWs, undefined),
                  groupId: 'aux-folder-grp',
                  worktreeId: folderWs,
                  contentType: 'editor',
                  label: 'placed-in-folder.ts',
                  customLabel: null,
                  color: null,
                  sortOrder: 0,
                  createdAt: 42
                }
              ]
            }
          }
        }
      }
    }

    writeDataFile(legacyProfile)

    const store1 = createStore()
    // Sync flush MUST be fenced while pending recovery export has not finished.
    expect(() => store1.flushOrThrow()).toThrow(/auxiliary draft recovery export/i)

    await store1.waitForPendingWrite()

    // Authoritative main-only Git listing arrives BEFORE renderer hydration and purges gitA::/work/vanished.
    const authoritativeListing: DetectedWorktreeListResult = {
      repoId: 'gitA',
      repoKind: 'git',
      authoritative: true,
      source: 'git',
      catalogVersion: { epoch: '1', sequence: 1 },
      worktrees: [
        {
          id: mainWs,
          repoId: 'gitA',
          path: '/work/main',
          head: 'abc123',
          branch: 'refs/heads/main',
          isBare: false,
          isMainWorktree: true,
          displayName: 'main',
          comment: '',
          linkedIssue: null,
          linkedLinearIssue: null,
          linkedPR: null,
          isArchived: false,
          isUnread: false,
          isPinned: false,
          sortOrder: 0,
          lastActivityAt: 0,
          ownership: 'orca-managed',
          selectedCheckout: true,
          visible: true
        }
      ]
    }
    dropWorkspacesTheListingInvalidates(store1, authoritativeListing)
    await store1.waitForPendingWrite()
    store1.flushOrThrow()
    await closeTestStores()

    // Reload #1 -> simulate renderer replacement save -> Reload #2 (double restart).
    const store2 = createStore()
    const salvaged = parseWorkspaceSessionSalvaging(store2.getWorkspaceSession())
    expect(salvaged.ok).toBe(true)
    if (!salvaged.ok) {
      throw new Error(salvaged.error)
    }
    expect(salvaged.droppedCount).toBe(0)
    store2.setWorkspaceSession(salvaged.value)
    store2.flushOrThrow()
    await closeTestStores()

    const store3 = createStore()
    const session3 = store3.getWorkspaceSession()
    // Vanished secondary checkout was purged from its dead bucket, yet rescued cleanly in floating + disk!
    expect(session3.openFilesByWorktree?.[vanishedWs]).toBeUndefined()
    const floating3 = session3.openFilesByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID] ?? []
    const rescuedVanished = floating3.find((f) => f.dirtyDraftContent === vanishedDraft)
    expect(rescuedVanished).toBeDefined()
    expect(readFileSync(rescuedVanished!.filePath, 'utf8')).toBe(vanishedDraft)

    // Invalid primary (language:null) was repaired and retains the merged draft.
    const repaired = floating3.find((f) => f.filePath === '/tmp/invalid-primary.ts')
    expect(repaired).toMatchObject({
      language: 'typescript',
      dirtyDraftContent: repairedPrimaryDraft,
      lastKnownDiskSignature: 'sig-repaired'
    })

    // Missing-path dirty record was exported with synthetic filename and rescued in floating.
    const rescuedMissingPath = floating3.find((f) => f.dirtyDraftContent === missingPathDraft)
    expect(rescuedMissingPath).toMatchObject({ isUntitled: true, deleteUntouchedOnClose: false })
    expect(rescuedMissingPath!.filePath.length).toBeGreaterThan(0)
    expect(readFileSync(rescuedMissingPath!.filePath, 'utf8')).toBe(missingPathDraft)

    // Cross-SSH same-path collision: SSH A stayed clean, SSH B's draft was never merged onto SSH A.
    const sshAFile = floating3.find(
      (f) => f.filePath === '/tmp/a' && f.externalSshTargetId === 'ssh-target-A'
    )
    expect(sshAFile).toBeDefined()
    expect(sshAFile!.dirtyDraftContent).toBeUndefined()
    const rescuedSshB = floating3.find((f) => f.dirtyDraftContent === sshBDraft)
    expect(rescuedSshB).toBeDefined()
    expect(rescuedSshB!.filePath).not.toBe('/tmp/a')
    expect(readFileSync(rescuedSshB!.filePath, 'utf8')).toBe(sshBDraft)

    // Child worktree file placed in parent folder workspace keeps file in mainWs and tab in folderWs!
    expect(
      session3.openFilesByWorktree?.[mainWs]?.find(
        (f) => f.filePath === '/work/main/placed-in-folder.ts'
      )
    ).toMatchObject({ dirtyDraftContent: folderPlacedDraft })
    expect(
      session3.unifiedTabs?.[folderWs]?.find(
        (tab) =>
          tab.entityId === ownedEditorFileId('/work/main/placed-in-folder.ts', mainWs, undefined)
      )
    ).toBeDefined()

    // Explicit recovery status manifest records every exported raw dirty draft (including vanished checkout).
    const statusRecord = JSON.parse(
      readFileSync(auxiliaryDraftRecoveryStatusPath(join(testState.dir, 'orca-data.json')), 'utf8')
    )
    expect(statusRecord).toMatchObject({ version: 1, status: 'completed' })
    const reasons = new Set(statusRecord.entries.map((entry: { reason: string }) => entry.reason))
    expect(reasons.has('imported-dirty-draft')).toBe(true)
    expect(reasons.has('repaired-primary-draft')).toBe(true)
    expect(reasons.has('missing-path-draft')).toBe(true)
    expect(reasons.has('owner-collision')).toBe(true)
    expect(reasons.has('purged-workspace-draft')).toBe(true)
  })

  it('freezes profile writes and rejects waitForPendingWrite when durable recovery file export fails so raw 0.6.0 state cannot be overwritten', async () => {
    writeDataFile({ placeholder: true })
    const runtime: Parameters<typeof enqueueLegacyAuxiliaryDraftRecoveryExports>[0] = {
      dataFile: join(testState.dir, 'orca-data.json'),
      pendingAuxiliaryDraftExports: [
        {
          // Use a path whose parent is an existing regular file (`orca-data.json`) to trigger ENOTDIR/EEXIST cleanly.
          recoveryFilePath: join(testState.dir, 'orca-data.json', 'nested', 'draft.ts'),
          content: 'precious draft',
          contentSha256: '',
          slotKey: 'aux-1',
          reason: 'conflicting-draft' as const,
          originalHostId: 'local' as const,
          originalWorktreeId: 'r1::/repo',
          originalFilePath: '/repo/draft.ts',
          originalRelativePath: 'draft.ts'
        }
      ],
      exportedAuxiliaryRecoveryPaths: new Set(),
      pendingSnapshotFileWork: null,
      writesFrozen: false,
      writesFrozenByAuxiliaryExport: false,
      auxiliaryDraftExportState: 'idle',
      auxiliaryDraftExportError: null,
      fatalMutationError: null,
      quitFlushStarted: false,
      profileMaintenancePending: false
    }
    expect(enqueueLegacyAuxiliaryDraftRecoveryExports(runtime)).toBe(true)
    expect(runtime.writesFrozen).toBe(true)
    await runtime.pendingSnapshotFileWork
    expect(runtime.writesFrozen).toBe(true)
    expect(runtime.auxiliaryDraftExportState).toBe('failed')
    expect(runtime.auxiliaryDraftExportError).toBeInstanceOf(Error)
    expect(runtime.fatalMutationError).toBeInstanceOf(Error)

    // Real Store: if recovered-auxiliary-drafts cannot be created (e.g. blocked by a file),
    // waitForPendingWrite() rejects (never mistakes settled promise for success), flushOrThrow() throws,
    // and the original 0.6.0 state on disk remains completely untouched.
    const blockedDir = mkdtempSync(join(tmpdir(), 'orca-aux-deck-fail-'))
    const prevDir = testState.dir
    testState.dir = blockedDir
    try {
      const defaults = getDefaultPersistedState(blockedDir)
      writeDataFile({
        ...defaults,
        workspaceSession: {
          ...defaults.workspaceSession,
          auxiliaryEditorDecksBySlot: {
            'aux-1': {
              deckOpenFilesByWorkspace: {
                [FLOATING_TERMINAL_WORKTREE_ID]: [
                  {
                    filePath: '/tmp/precious.ts',
                    relativePath: 'precious.ts',
                    worktreeId: FLOATING_TERMINAL_WORKTREE_ID,
                    language: 'typescript',
                    dirtyDraftContent: 'never overwrite raw 0.6.0 state'
                  }
                ]
              }
            }
          }
        }
      })
      writeFileSync(join(blockedDir, RECOVERED_AUXILIARY_DRAFTS_DIR), 'blocking-file', 'utf8')
      const blockedStore = createStore()
      await expect(blockedStore.waitForPendingWrite()).rejects.toThrow()
      expect(() => blockedStore.flushOrThrow()).toThrow()
      expect(readPersistedStateJson()).toContain('auxiliaryEditorDecksBySlot')
      await closeTestStores()
    } finally {
      testState.dir = prevDir
      rmSync(blockedDir, { recursive: true, force: true })
    }
  })

  it('hands off pending auxiliary draft recovery exports from legacy JSON-only -> SQLite migration and persists recovery-status.json', async () => {
    const jsonDir = mkdtempSync(join(tmpdir(), 'orca-aux-json-only-'))
    try {
      const dataFile = join(jsonDir, 'orca-data.json')
      const databaseFile = profileStateDatabaseFile(jsonDir)
      const defaults = getDefaultPersistedState(jsonDir)
      const draftBody = 'json-only 0.6.0 profile detached draft\n'
      writeFileSync(
        dataFile,
        JSON.stringify({
          ...defaults,
          workspaceSession: {
            ...defaults.workspaceSession,
            auxiliaryEditorDecksBySlot: {
              'aux-legacy': {
                deckOpenFilesByWorkspace: {
                  'gone-repo::/deleted': [
                    {
                      filePath: '/deleted/notes.md',
                      relativePath: 'notes.md',
                      worktreeId: 'gone-repo::/deleted',
                      language: 'markdown',
                      dirtyDraftContent: draftBody
                    }
                  ]
                }
              }
            }
          }
        }),
        'utf8'
      )
      const created = createProfileStateStore({
        userDataPath: jsonDir,
        dataFile,
        databaseFile,
        profileId: 'legacy-json-test'
      })
      expect(created.migrated).toBe(true)
      try {
        await created.store.waitForPendingWrite()
        const status = JSON.parse(readFileSync(auxiliaryDraftRecoveryStatusPath(dataFile), 'utf8'))
        expect(status).toMatchObject({ version: 1, status: 'completed', count: 1 })
        expect(readFileSync(status.entries[0].recoveryFilePath, 'utf8')).toBe(draftBody)
      } finally {
        await created.store.freezeWritesAsync()
      }
    } finally {
      rmSync(jsonDir, { recursive: true, force: true })
    }
  })
})
