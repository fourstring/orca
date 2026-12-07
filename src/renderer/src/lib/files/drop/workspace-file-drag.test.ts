import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceDragTokenRecord } from '../../../../../shared/multi-window/window-bus-protocol'
import {
  clearActiveWorkspaceFileDragForTest,
  hasWorkspaceFileDragType,
  readWorkspaceFileDragPaths,
  readWorkspaceFileDragSource,
  WORKSPACE_FILE_DRAG_SOURCE_MIME,
  WORKSPACE_FILE_PATHS_MIME,
  writeWorkspaceFileDragPaths,
  writeWorkspaceFileDragSource
} from './workspace-file-drag'
import {
  WORKSPACE_FILE_DRAG_TOKEN_MIME,
  WORKSPACE_FILE_DRAG_TOKEN_TTL_MS
} from './workspace-file-drag-session'

function createFakeDataTransfer(): Pick<DataTransfer, 'getData' | 'setData' | 'types'> {
  const store = new Map<string, string>()
  return {
    get types() {
      return [...store.keys()]
    },
    setData: (type: string, value: string) => {
      store.set(type, value)
    },
    getData: (type: string) => store.get(type) ?? ''
  }
}

describe('workspace file drag authentication boundary', () => {
  afterEach(() => {
    clearActiveWorkspaceFileDragForTest()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('rejects forged MIME payloads that did not originate from an active internal drag', () => {
    const forged = createFakeDataTransfer()
    forged.setData(WORKSPACE_FILE_PATHS_MIME, JSON.stringify(['Write-Output', 'PWNED']))
    forged.setData(
      WORKSPACE_FILE_DRAG_SOURCE_MIME,
      JSON.stringify({ executionHostId: 'local', workspaceId: 'x', version: 1 })
    )

    expect(hasWorkspaceFileDragType(forged)).toBe(false)
    expect(readWorkspaceFileDragSource(forged)).toBeNull()
    expect(readWorkspaceFileDragPaths(forged)).toEqual({
      byteLength: 0,
      pathCount: 0,
      paths: [],
      status: 'accepted'
    })
  })

  it('accepts an active internal drag and invalidates its token once the drag ends', () => {
    const legitimate = createFakeDataTransfer()
    legitimate.setData(WORKSPACE_FILE_PATHS_MIME, JSON.stringify(['/repo/src/index.ts']))
    writeWorkspaceFileDragSource(legitimate, {
      executionHostId: 'local',
      workspaceId: 'wt-1'
    })

    expect(hasWorkspaceFileDragType(legitimate)).toBe(true)
    expect(readWorkspaceFileDragSource(legitimate)).toEqual({
      executionHostId: 'local',
      workspaceId: 'wt-1'
    })
    expect(readWorkspaceFileDragPaths(legitimate)).toMatchObject({
      status: 'accepted',
      paths: ['/repo/src/index.ts']
    })

    // Forged payload with wrong token is rejected even while a real internal drag is active.
    const spoofDuringActive = createFakeDataTransfer()
    spoofDuringActive.setData(WORKSPACE_FILE_PATHS_MIME, JSON.stringify(['whoami']))
    spoofDuringActive.setData(
      WORKSPACE_FILE_DRAG_SOURCE_MIME,
      JSON.stringify({ executionHostId: 'local', workspaceId: 'wt-1', version: 1, token: 'wrong' })
    )
    expect(readWorkspaceFileDragSource(spoofDuringActive)).toBeNull()
    expect(readWorkspaceFileDragPaths(spoofDuringActive)).toMatchObject({
      status: 'accepted',
      paths: []
    })

    // After dragend, replaying the previously captured legitimate payload is rejected.
    clearActiveWorkspaceFileDragForTest()
    expect(hasWorkspaceFileDragType(legitimate)).toBe(false)
    expect(readWorkspaceFileDragSource(legitimate)).toBeNull()
    expect(readWorkspaceFileDragPaths(legitimate)).toMatchObject({
      status: 'accepted',
      paths: []
    })
  })

  it('allows internal path drags even when source metadata is omitted, while keeping source null', () => {
    const internalMove = createFakeDataTransfer()
    writeWorkspaceFileDragPaths(internalMove, ['/repo/a.ts', '/repo/b.ts'], '/repo/a.ts')

    expect(hasWorkspaceFileDragType(internalMove)).toBe(true)
    expect(readWorkspaceFileDragSource(internalMove)).toBeNull()
    expect(readWorkspaceFileDragPaths(internalMove)).toMatchObject({
      status: 'accepted',
      paths: ['/repo/a.ts', '/repo/b.ts']
    })
  })

  it('accepts synced cross-window broker tokens until 30s expiry and rejects forged tokens', () => {
    vi.useFakeTimers()
    vi.setSystemTime(200_000)

    const syncListeners = new Set<(tokens: readonly WorkspaceDragTokenRecord[]) => void>()
    vi.stubGlobal('window', {
      addEventListener: () => undefined,
      api: {
        windows: {
          issueDragToken: () => Promise.resolve(null),
          revokeDragToken: () => Promise.resolve(),
          onDragTokensSynced: (listener: (tokens: readonly WorkspaceDragTokenRecord[]) => void) => {
            syncListeners.add(listener)
            return () => syncListeners.delete(listener)
          }
        }
      }
    })

    // Initialize bridge subscription before receiving a cross-window broker sync.
    expect(hasWorkspaceFileDragType(createFakeDataTransfer())).toBe(false)

    const crossWindowPayload = createFakeDataTransfer()
    crossWindowPayload.setData(WORKSPACE_FILE_DRAG_TOKEN_MIME, 'broker-tok-cross')
    crossWindowPayload.setData(WORKSPACE_FILE_PATHS_MIME, JSON.stringify(['/repo/cross.ts']))
    crossWindowPayload.setData(
      WORKSPACE_FILE_DRAG_SOURCE_MIME,
      JSON.stringify({
        executionHostId: 'local',
        workspaceId: 'wt-aux',
        version: 1,
        token: 'broker-tok-cross'
      })
    )

    for (const listener of syncListeners) {
      listener([
        {
          token: 'broker-tok-cross',
          issuedByWindowId: 'win_aux_1',
          expiresAt: 200_000 + WORKSPACE_FILE_DRAG_TOKEN_TTL_MS
        }
      ])
    }

    expect(hasWorkspaceFileDragType(crossWindowPayload)).toBe(true)
    expect(readWorkspaceFileDragSource(crossWindowPayload)).toEqual({
      executionHostId: 'local',
      workspaceId: 'wt-aux'
    })
    expect(readWorkspaceFileDragPaths(crossWindowPayload)).toMatchObject({
      status: 'accepted',
      paths: ['/repo/cross.ts']
    })

    // Forged payload with wrong token is still rejected while cross-window token is active.
    const forgedPayload = createFakeDataTransfer()
    forgedPayload.setData(WORKSPACE_FILE_DRAG_TOKEN_MIME, 'forged-tok')
    forgedPayload.setData(WORKSPACE_FILE_PATHS_MIME, JSON.stringify(['/etc/passwd']))
    expect(readWorkspaceFileDragPaths(forgedPayload)).toMatchObject({
      status: 'accepted',
      paths: []
    })

    // Expires automatically at 30,000 ms even without another sync push.
    vi.advanceTimersByTime(WORKSPACE_FILE_DRAG_TOKEN_TTL_MS)
    expect(hasWorkspaceFileDragType(crossWindowPayload)).toBe(false)
    expect(readWorkspaceFileDragPaths(crossWindowPayload)).toMatchObject({
      status: 'accepted',
      paths: []
    })
  })

  it('clears source-window active broker token on synced revocation and expires local tokens after 30s', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(300_000)

    const domListeners = new Map<string, ((event: unknown) => void)[]>()
    const syncListeners = new Set<(tokens: readonly WorkspaceDragTokenRecord[]) => void>()
    const issuedRecord: WorkspaceDragTokenRecord = {
      token: 'broker-tok-source',
      issuedByWindowId: 'win_primary',
      expiresAt: 300_000 + WORKSPACE_FILE_DRAG_TOKEN_TTL_MS
    }
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        const list = domListeners.get(type) ?? []
        list.push(listener)
        domListeners.set(type, list)
      },
      api: {
        windows: {
          issueDragToken: () => Promise.resolve(issuedRecord),
          revokeDragToken: () => Promise.resolve(),
          onDragTokensSynced: (listener: (tokens: readonly WorkspaceDragTokenRecord[]) => void) => {
            syncListeners.add(listener)
            return () => syncListeners.delete(listener)
          }
        }
      }
    })

    // Trigger pointerdown prefetch on a draggable row, then start drag synchronously.
    expect(hasWorkspaceFileDragType(createFakeDataTransfer())).toBe(false)
    for (const listener of domListeners.get('pointerdown') ?? []) {
      listener({
        target: { closest: (selector: string) => (selector === '[draggable="true"]' ? {} : null) }
      })
    }
    await Promise.resolve()
    await Promise.resolve()

    const sourceDrag = createFakeDataTransfer()
    writeWorkspaceFileDragPaths(sourceDrag, ['/repo/unmounted-row.ts'])
    expect(sourceDrag.getData(WORKSPACE_FILE_DRAG_TOKEN_MIME)).toBe('broker-tok-source')
    expect(readWorkspaceFileDragPaths(sourceDrag)).toMatchObject({
      status: 'accepted',
      paths: ['/repo/unmounted-row.ts']
    })

    // Broker broadcasts empty snapshot (revoked after drop in another window without dragend).
    for (const listener of syncListeners) {
      listener([])
    }
    expect(hasWorkspaceFileDragType(sourceDrag)).toBe(false)
    expect(readWorkspaceFileDragPaths(sourceDrag)).toMatchObject({
      status: 'accepted',
      paths: []
    })

    // Local fallback token (no prefetched broker token) also expires after 30,000 ms without dragend.
    const localDrag = createFakeDataTransfer()
    writeWorkspaceFileDragPaths(localDrag, ['/repo/local.ts'])
    vi.advanceTimersByTime(WORKSPACE_FILE_DRAG_TOKEN_TTL_MS - 1)
    expect(readWorkspaceFileDragPaths(localDrag)).toMatchObject({
      status: 'accepted',
      paths: ['/repo/local.ts']
    })
    vi.advanceTimersByTime(1)
    expect(hasWorkspaceFileDragType(localDrag)).toBe(false)
    expect(readWorkspaceFileDragPaths(localDrag)).toMatchObject({
      status: 'accepted',
      paths: []
    })
  })
})
