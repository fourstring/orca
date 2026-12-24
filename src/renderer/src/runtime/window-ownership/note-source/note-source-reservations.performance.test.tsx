// @vitest-environment happy-dom
// Guards WP6d-r1 Issue 5: unstable useSyncExternalStore subscribe + unconditional empty-response
// notification caused single-subscriber unmount/remount bucket thrash and continuous query IPC.
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { setWindowOwnershipSnapshot } from '@/lib/workspace/ownership/window-ownership-client'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import { SELF_LOCAL_AUTHORITY } from '../../../../../shared/execution-host/host-authority'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import { countIo } from '../../../../../shared/testing/operation-count.test-support'
import type {
  NoteReservationQueryResult,
  NoteReservationsChangedNotice
} from '../../../../../shared/window-ownership/window-note-reservation'
import {
  resetNoteReservationClientForTests,
  useNoteReservationView
} from './note-source-reservations'

const WT = 'repo::/work/perf'
const OWNER: DiffCommentOwner = {
  kind: 'worktree',
  worktreeId: WT,
  authority: SELF_LOCAL_AUTHORITY
}

function makeNote(id: string, body: string, updatedAt: number): DiffComment {
  return {
    id,
    worktreeId: WT,
    filePath: 'src/a.ts',
    lineNumber: 3,
    body,
    createdAt: 1,
    updatedAt,
    side: 'modified'
  }
}

function ReservationProbe({
  owner,
  notes,
  renderTick
}: {
  readonly owner: DiffCommentOwner
  readonly notes: readonly DiffComment[]
  readonly renderTick: number
}): null {
  useNoteReservationView(owner, notes)
  void renderTick
  return null
}

async function settleMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('note-source-reservations subscription stability perf contract', () => {
  const previousApi = window.api

  afterEach(() => {
    cleanup()
    resetNoteReservationClientForTests()
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} })
    Reflect.set(window, 'api', previousApi)
  })

  it('performs exactly one query on mount, zero on idle rerenders or after unmount, and one on version change', async () => {
    const io = countIo()
    type ChangedListener = (notice: NoteReservationsChangedNotice) => void
    const changedListener: { current: ChangedListener | null } = { current: null }
    try {
      const query = io.wrap('rpc', async (): Promise<NoteReservationQueryResult> => ({
        ok: true,
        revision: 1,
        items: []
      }))
      Object.assign(window, {
        api: {
          ownership: {
            windowKey: 'main',
            windowKind: 'main',
            requests: {
              nextId: () => 1,
              listNoteTargets: async () => ({
                status: 'targets' as const,
                items: [],
                partial: false
              }),
              deliverNotes: async () => ({
                status: 'notExecuted' as const,
                reason: 'unsupported' as const
              }),
              listen: () => () => {}
            },
            noteReservations: {
              query,
              releaseUnconfirmed: async () => ({ ok: true as const, revision: 1 }),
              confirmCleaned: async () => ({ ok: true as const, revision: 1 }),
              onChanged: (cb: ChangedListener) => {
                changedListener.current = cb
                return () => {
                  changedListener.current = null
                }
              }
            }
          }
        }
      })
      setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })

      const v1 = makeNote('n1', 'Initial', 1)
      const beforeMount = io.read()
      const view = render(<ReservationProbe owner={OWNER} notes={[v1]} renderTick={0} />)
      await settleMicrotasks()
      expect(io.delta(beforeMount)).toEqual({ fs: 0, rpc: 1, sql: 0 })

      // Unrelated parent re-renders with identical note versions must not rebuild bucket or re-query.
      const beforeRerenders = io.read()
      for (let tick = 1; tick <= 5; tick += 1) {
        view.rerender(<ReservationProbe owner={OWNER} notes={[v1]} renderTick={tick} />)
        await settleMicrotasks()
      }
      expect(io.delta(beforeRerenders)).toEqual({ fs: 0, rpc: 0, sql: 0 })

      // Editing a note version must trigger exactly one fresh query.
      const beforeEdit = io.read()
      const v2 = makeNote('n1', 'Edited V2', 2)
      view.rerender(<ReservationProbe owner={OWNER} notes={[v2]} renderTick={6} />)
      await settleMicrotasks()
      expect(io.delta(beforeEdit)).toEqual({ fs: 0, rpc: 1, sql: 0 })

      // After unmount (closed/idle), global events must trigger zero IPC.
      view.unmount()
      const beforeIdle = io.read()
      changedListener.current?.({
        v: 1,
        display: { hostId: 'local', workspaceKey: WT },
        revision: 99
      })
      setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })
      await settleMicrotasks()
      expect(io.delta(beforeIdle)).toEqual({ fs: 0, rpc: 0, sql: 0 })
    } finally {
      io.restore()
    }
  })
})
