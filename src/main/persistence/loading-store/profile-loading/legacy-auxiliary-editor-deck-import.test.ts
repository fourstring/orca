import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaultPersistedState } from '../../../../shared/orca-profiles/constants'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import { parseWorkspaceSessionSalvaging } from '../../../../shared/workspace-session/workspace-session-salvage'
import {
  closeTestStores,
  createStore,
  makeRepo,
  readPersistedStateJson,
  testState,
  writeDataFile
} from '../../persistence-test-harness'
import { enqueueLegacyAuxiliaryDraftRecoveryExports } from './legacy-auxiliary-draft-recovery-export'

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
  })

  it('freezes profile writes when durable recovery file export fails so raw 0.6.0 state cannot be overwritten', async () => {
    writeDataFile({ placeholder: true })
    const runtime: Parameters<typeof enqueueLegacyAuxiliaryDraftRecoveryExports>[0] = {
      pendingAuxiliaryDraftExports: [
        {
          // Use a path whose parent is an existing regular file (`orca-data.json`) to trigger ENOTDIR/EEXIST cleanly.
          recoveryFilePath: join(testState.dir, 'orca-data.json', 'nested', 'draft.ts'),
          content: 'precious draft',
          slotKey: 'aux-1',
          reason: 'conflicting-draft' as const,
          originalHostId: 'local' as const,
          originalWorktreeId: 'r1::/repo',
          originalFilePath: '/repo/draft.ts',
          originalRelativePath: 'draft.ts'
        }
      ],
      pendingSnapshotFileWork: null,
      writesFrozen: false,
      fatalMutationError: null
    }
    enqueueLegacyAuxiliaryDraftRecoveryExports(runtime)
    await runtime.pendingSnapshotFileWork
    expect(runtime.writesFrozen).toBe(true)
    expect(runtime.fatalMutationError).toBeInstanceOf(Error)
  })
})
