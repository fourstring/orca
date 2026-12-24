import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  diffCommentSendKey,
  isNoteInFlight
} from '@/components/notes/delivery/notes-send-in-flight'
import { createStore, host, note, OWNER, shown, WT } from './diff-comment-host.test-fixture'
import { verifyUnsentDiffComments } from './diff-comment-delivery-cleanup'
import {
  forgetDiffCommentFailureOwners,
  hasUnpersistedDiffCommentEdit
} from './diff-comment-failure-owners'

type ToastOptions = { action?: { label: string; onClick: () => void } }
const toastError = vi.hoisted(() => vi.fn<(message: string, options?: ToastOptions) => void>())
const toastDismiss = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({
  toast: { info: vi.fn(), success: vi.fn(), error: toastError, dismiss: toastDismiss }
}))

describe('removing delivered review notes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    host.ignoresCleanup = false
    host.gate = null
    host.dropNextAck = false
    forgetDiffCommentFailureOwners([WT])
  })

  afterEach(() => {
    forgetDiffCommentFailureOwners([WT])
  })

  it('keeps a note the host did not remove out of Send, and Remove removes it', async () => {
    const a = note('a')
    const store = createStore([a])
    host.ignoresCleanup = true

    expect(await store.getState().clearDeliveredDiffComments(OWNER, [a])).toBe(false)

    // Not reported as removed: the note stays, marked sent, so Send does not offer it again.
    expect(shown(store).map((n) => n.id)).toEqual(['a'])
    expect(shown(store)[0].sentAt).toBeGreaterThan(0)
    expect(isNoteInFlight(diffCommentSendKey(OWNER, a))).toBe(false)
    await vi.waitFor(() => expect(host.notes[0]?.sentAt).toBeGreaterThan(0))
    const options = toastError.mock.calls[0][1]
    expect(toastError.mock.calls[0][0]).toBe("Notes sent, but they're still in the list.")
    expect(options?.action?.label).toBe('Remove')

    host.ignoresCleanup = false
    options?.action?.onClick()
    await vi.waitFor(() => expect(shown(store)).toEqual([]))
    expect(host.notes).toEqual([])
    expect(toastDismiss).toHaveBeenCalled()
  })

  it('leaves a note edited after delivery sendable when removal fails', async () => {
    const a = note('a')
    const store = createStore([a])
    host.ignoresCleanup = true
    const release = Promise.withResolvers<void>()
    host.gate = async (updates) => {
      if (updates.deliveredDiffCommentSnapshots) {
        await release.promise
      }
    }
    const clearing = store.getState().clearDeliveredDiffComments(OWNER, [a])
    const editing = store.getState().updateDiffComment(OWNER, 'a', 'Edited sample note')
    release.resolve()
    expect(await clearing).toBe(false)
    expect(await editing).toBe(true)
    expect(shown(store)[0].body).toBe('Edited sample note')
    expect(shown(store)[0].sentAt).toBeUndefined()
  })

  it('still rolls back a queued note whose write fails after removal settles', async () => {
    const a = note('a')
    const store = createStore([a])
    const release = Promise.withResolvers<void>()
    host.gate = async (updates) => {
      if (updates.deliveredDiffCommentSnapshots) {
        await release.promise
        return
      }
      if (updates.diffComments?.some((n) => n.body === 'Unsaved sample note')) {
        throw new Error('Sample write refused before commit')
      }
    }
    const clearing = store.getState().clearDeliveredDiffComments(OWNER, [a])
    const adding = store.getState().addDiffComment(OWNER, {
      worktreeId: WT,
      filePath: 'sample.ts',
      lineNumber: 2,
      body: 'Unsaved sample note',
      side: 'modified'
    })
    expect(shown(store).map((n) => n.body)).toEqual([a.body, 'Unsaved sample note'])
    release.resolve()
    expect(await clearing).toBe(true)
    expect(await adding).toBeNull()
    // The refused note is not left on screen as if it were saved.
    expect(shown(store)).toEqual([])
    expect(host.notes).toEqual([])
  })

  it('keeps a later edit when an earlier queued write fails', async () => {
    const a = note('a')
    const store = createStore([a])
    const release = Promise.withResolvers<void>()
    let ordinaryWrites = 0
    host.gate = async (updates) => {
      if (updates.deliveredDiffCommentSnapshots) {
        await release.promise
        return
      }
      ordinaryWrites += 1
      if (ordinaryWrites === 1) {
        throw new Error('Sample write refused before commit')
      }
    }
    const clearing = store.getState().clearDeliveredDiffComments(OWNER, [a])
    const adding = store.getState().addDiffComment(OWNER, {
      worktreeId: WT,
      filePath: 'sample.ts',
      lineNumber: 2,
      body: 'Unsaved sample note',
      side: 'modified'
    })
    const added = shown(store).find((n) => n.body === 'Unsaved sample note')
    expect(added).toBeDefined()
    // A user edit after the queued write: rollback must not undo it.
    const editing = store.getState().updateDiffComment(OWNER, added!.id, 'Later sample edit')
    release.resolve()
    await clearing
    await adding
    await editing
    expect(shown(store).map((n) => n.body)).toEqual(['Later sample edit'])
    expect(host.notes.map((n) => n.body)).toEqual(['Later sample edit'])
  })

  it('keeps a note edited after the send captured it, and removes the rest', async () => {
    const [a, b] = [note('a'), note('b')]
    const store = createStore([a, b])
    expect(await store.getState().updateDiffComment(OWNER, 'a', 'Edited mid-send')).toBe(true)

    expect(await store.getState().clearDeliveredDiffComments(OWNER, [a, b])).toBe(true)

    expect(shown(store).map((n) => [n.id, n.body, n.sentAt])).toEqual([
      ['a', 'Edited mid-send', undefined]
    ])
    expect(host.notes.map((n) => n.body)).toEqual(['Edited mid-send'])
  })

  it('cleans the host revision when the successor only shows a newer edit', async () => {
    const delivered = note('a', 'Original')
    const edited = note('a', 'Edited')
    const store = createStore([edited])
    host.notes = [delivered, note('b', 'Other')]

    const cleared = await store.getState().clearDeliveredDiffComments(OWNER, [delivered], {
      requireHostConfirmation: true
    })

    expect(cleared).toBe(true)
    expect(host.notes.map((entry) => entry.body)).toEqual(['Other'])
    expect(shown(store).map((entry) => [entry.body, entry.sentAt])).toEqual([['Edited', undefined]])
  })

  it('shares a failed host cleanup with a concurrent handoff', async () => {
    const delivered = note('a')
    const store = createStore([delivered])
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    host.ignoresCleanup = true
    host.gate = async (updates) => {
      if (updates.deliveredDiffCommentSnapshots) {
        started.resolve()
        await release.promise
      }
    }
    const first = store.getState().clearDeliveredDiffComments(OWNER, [delivered])
    await started.promise
    const takeover = store.getState().clearDeliveredDiffComments(OWNER, [delivered], {
      requireHostConfirmation: true
    })
    release.resolve()
    expect(await Promise.all([first, takeover])).toEqual([false, false])
    expect(shown(store)[0].sentAt).toBeGreaterThan(0)
    await vi.waitFor(() => expect(host.notes[0]?.sentAt).toBeGreaterThan(0))
  })

  it('refuses a batch if another window edits, sends or removes one note', async () => {
    const first = note('a', 'Original')
    const second = note('b', 'Unchanged')
    const store = createStore([first, second])
    const guard = { isCurrent: () => true }
    const verify = (): Promise<boolean> => verifyUnsentDiffComments(OWNER, shown(store), guard)
    expect(await verify()).toBe(true)
    host.notes = [note('a', 'Changed elsewhere'), second]
    expect(await verify()).toBe(false)
    host.notes = [{ ...first, sentAt: 42 }, second]
    expect(await verify()).toBe(false)
    host.notes = [second]
    expect(await verify()).toBe(false)
  })

  it('preserves a newer host edit after losing the cleanup reply and retrying', async () => {
    const original = note('a', 'Original')
    const edited = note('a', 'Edited elsewhere')
    const store = createStore([original])
    const guard = { isCurrent: () => true }
    host.notes = [edited]
    host.dropNextAck = true
    const cleanup = (): Promise<boolean> =>
      store.getState().clearDeliveredDiffComments(OWNER, [original], {
        requireHostConfirmation: true,
        guard
      })

    expect(await cleanup()).toBe(false)
    expect(shown(store)[0].sentAt).toBeGreaterThan(0)
    expect(await verifyUnsentDiffComments(OWNER, [edited], guard)).toBe(true)
    expect(await cleanup()).toBe(true)
    expect(host.notes).toEqual([edited])
    expect(shown(store)).toEqual([edited])
  })

  it('keeps both copies intact when ownership changes while cleanup waits', async () => {
    const delivered = note('a', 'Original')
    const store = createStore([delivered])
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let current = true
    const guard = { isCurrent: () => current }
    host.gate = async () => {
      started.resolve()
      await release.promise
    }
    const reading = verifyUnsentDiffComments(OWNER, [delivered], guard)
    await started.promise
    const clearing = store.getState().clearDeliveredDiffComments(OWNER, [delivered], {
      requireHostConfirmation: true,
      guard
    })
    current = false
    release.resolve()
    expect(await Promise.all([reading, clearing])).toEqual([false, false])
    expect(host.notes).toEqual([delivered])
    expect(shown(store)).toEqual([delivered])
  })

  it('keeps a queued edit on store and host after lost cleanup reply and retry', async () => {
    const v1 = note('a', 'Original')
    const peer = note('b', 'Peer note')
    const store = createStore([v1])
    host.notes = [v1, peer]
    const guard = { isCurrent: () => true }
    const cleanupStarted = Promise.withResolvers<void>()
    const releaseCleanup = Promise.withResolvers<void>()
    host.gate = async (updates) => {
      if (updates.deliveredDiffCommentSnapshots) {
        cleanupStarted.resolve()
        await releaseCleanup.promise
      }
    }

    const clearing = store.getState().clearDeliveredDiffComments(OWNER, [v1], {
      requireHostConfirmation: true,
      guard
    })
    await cleanupStarted.promise
    const editing = store.getState().updateDiffComment(OWNER, 'a', 'Edited V2')
    host.dropNextAck = true
    releaseCleanup.resolve()

    expect(await clearing).toBe(false)
    expect(await editing).toBe(true)
    expect(shown(store).map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Edited V2', undefined]
    ])
    expect(host.notes.map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['b', 'Peer note', undefined],
      ['a', 'Edited V2', undefined]
    ])

    host.gate = null
    expect(
      await store.getState().clearDeliveredDiffComments(OWNER, [v1], {
        requireHostConfirmation: true,
        guard
      })
    ).toBe(true)
    expect(shown(store).map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Edited V2', undefined]
    ])
    expect(host.notes.map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['b', 'Peer note', undefined],
      ['a', 'Edited V2', undefined]
    ])
    expect(await verifyUnsentDiffComments(OWNER, shown(store), guard)).toBe(true)
  })

  it('preserves a newer host edit when another write follows a lost cleanup reply', async () => {
    const v1 = note('a', 'Original')
    const b1 = note('b', 'Second')
    const peerV2 = note('a', 'Peer edited elsewhere')
    const store = createStore([v1, b1])
    host.notes = [peerV2, b1]
    const guard = { isCurrent: () => true }
    const cleanupStarted = Promise.withResolvers<void>()
    const releaseCleanup = Promise.withResolvers<void>()
    host.gate = async (updates) => {
      if (updates.deliveredDiffCommentSnapshots) {
        cleanupStarted.resolve()
        await releaseCleanup.promise
      }
    }

    const clearing = store.getState().clearDeliveredDiffComments(OWNER, [v1], {
      requireHostConfirmation: true,
      guard
    })
    await cleanupStarted.promise
    const editingOther = store.getState().updateDiffComment(OWNER, 'b', 'Second edited')
    host.dropNextAck = true
    releaseCleanup.resolve()

    expect(await clearing).toBe(false)
    expect(await editingOther).toBe(true)
    expect(host.notes.map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Peer edited elsewhere', undefined],
      ['b', 'Second edited', undefined]
    ])

    host.gate = null
    expect(
      await store.getState().clearDeliveredDiffComments(OWNER, [v1], {
        requireHostConfirmation: true,
        guard
      })
    ).toBe(true)
    expect(shown(store).map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Peer edited elsewhere', undefined],
      ['b', 'Second edited', undefined]
    ])
    expect(host.notes.map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Peer edited elsewhere', undefined],
      ['b', 'Second edited', undefined]
    ])
  })

  it('keeps an edit after an unrelated write succeeds behind a lost cleanup reply', async () => {
    const a1 = note('a', 'Original A')
    const b1 = note('b', 'Original B')
    const store = createStore([a1, b1])
    host.notes = [a1, b1]
    const guard = { isCurrent: () => true }
    const cleanupStarted = Promise.withResolvers<void>()
    const releaseCleanup = Promise.withResolvers<void>()
    host.gate = async (updates) => {
      if (updates.deliveredDiffCommentSnapshots) {
        cleanupStarted.resolve()
        await releaseCleanup.promise
      }
    }

    const clearing = store.getState().clearDeliveredDiffComments(OWNER, [a1], {
      requireHostConfirmation: true,
      guard
    })
    await cleanupStarted.promise
    const editingB = store.getState().updateDiffComment(OWNER, 'b', 'Edited B')
    host.dropNextAck = true
    releaseCleanup.resolve()

    expect(await clearing).toBe(false)
    expect(await editingB).toBe(true)
    host.gate = null
    expect(await store.getState().updateDiffComment(OWNER, 'a', 'Edited A V2')).toBe(true)
    expect(host.notes.map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['b', 'Edited B', undefined],
      ['a', 'Edited A V2', undefined]
    ])
    expect(shown(store).map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Edited A V2', undefined],
      ['b', 'Edited B', undefined]
    ])
  })

  it('keeps the edit on recovery read failure and saves on retry', async () => {
    const v1 = note('a', 'Original')
    const store = createStore([v1])
    host.notes = [v1]
    const guard = { isCurrent: () => true }
    const cleanupStarted = Promise.withResolvers<void>()
    const releaseCleanup = Promise.withResolvers<void>()
    host.gate = async (updates) => {
      if (updates.deliveredDiffCommentSnapshots) {
        cleanupStarted.resolve()
        await releaseCleanup.promise
        return
      }
      if (!updates.diffComments) {
        throw new Error('Authoritative host read unavailable')
      }
    }

    const clearing = store.getState().clearDeliveredDiffComments(OWNER, [v1], {
      requireHostConfirmation: true,
      guard
    })
    await cleanupStarted.promise
    const editing = store.getState().updateDiffComment(OWNER, 'a', 'Edited V2')
    host.dropNextAck = true
    releaseCleanup.resolve()

    expect(await clearing).toBe(false)
    expect(await editing).toBe(false)
    expect(shown(store).map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Edited V2', undefined]
    ])
    expect(host.notes).toEqual([])

    host.gate = null
    expect(await store.getState().updateDiffComment(OWNER, 'a', 'Edited V2')).toBe(true)
    expect(host.notes.map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Edited V2', undefined]
    ])
    expect(shown(store).map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Edited V2', undefined]
    ])
  })

  it('keeps user and later edits when host identity expires during recovery', async () => {
    const v1 = note('a', 'Original')
    const store = createStore([v1])
    host.notes = [v1]
    let current = true
    const guard = { isCurrent: () => current }
    const cleanupStarted = Promise.withResolvers<void>()
    const releaseCleanup = Promise.withResolvers<void>()
    const readStarted = Promise.withResolvers<void>()
    const releaseRead = Promise.withResolvers<void>()
    host.gate = async (updates) => {
      if (updates.deliveredDiffCommentSnapshots) {
        cleanupStarted.resolve()
        await releaseCleanup.promise
        return
      }
      if (!updates.diffComments) {
        readStarted.resolve()
        await releaseRead.promise
      }
    }

    const clearing = store.getState().clearDeliveredDiffComments(OWNER, [v1], {
      requireHostConfirmation: true,
      guard
    })
    await cleanupStarted.promise
    const editingV2 = store.getState().updateDiffComment(OWNER, 'a', 'Edited V2')
    host.dropNextAck = true
    releaseCleanup.resolve()
    await readStarted.promise

    const editingV3 = store.getState().updateDiffComment(OWNER, 'a', 'Edited V3')
    current = false
    releaseRead.resolve()

    expect(await clearing).toBe(false)
    expect(await editingV2).toBe(false)
    expect(await editingV3).toBe(false)
    expect(shown(store).map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Edited V3', undefined]
    ])
    expect(host.notes).toEqual([])
  })

  it('keeps host V3 and local unpersisted V2 when only editing B after read failure', async () => {
    const a1 = note('a', 'Original A')
    const b1 = note('b', 'Original B')
    const store = createStore([a1, b1])
    host.notes = [a1, b1]
    const guard = { isCurrent: () => true }
    const cleanupStarted = Promise.withResolvers<void>()
    const releaseCleanup = Promise.withResolvers<void>()
    host.gate = async (updates) => {
      if (updates.deliveredDiffCommentSnapshots) {
        cleanupStarted.resolve()
        await releaseCleanup.promise
        return
      }
      if (!updates.diffComments) {
        throw new Error('Authoritative host read unavailable')
      }
    }

    const clearing = store.getState().clearDeliveredDiffComments(OWNER, [a1], {
      requireHostConfirmation: true,
      guard
    })
    await cleanupStarted.promise
    const editingA = store.getState().updateDiffComment(OWNER, 'a', 'Edited A V2')
    host.dropNextAck = true
    releaseCleanup.resolve()

    expect(await clearing).toBe(false)
    expect(await editingA).toBe(false)
    expect(hasUnpersistedDiffCommentEdit(OWNER, 'a')).toBe(true)
    expect(host.notes.map((entry) => [entry.id, entry.body])).toEqual([['b', 'Original B']])

    const peerV3 = note('a', 'Peer A V3')
    host.notes = [b1, peerV3]
    host.gate = null

    expect(await store.getState().updateDiffComment(OWNER, 'b', 'Edited B')).toBe(true)
    expect(host.notes.map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['b', 'Edited B', undefined],
      ['a', 'Peer A V3', undefined]
    ])
    expect(shown(store).map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Edited A V2', undefined],
      ['b', 'Edited B', undefined]
    ])
    expect(hasUnpersistedDiffCommentEdit(OWNER, 'a')).toBe(true)

    expect(await store.getState().updateDiffComment(OWNER, 'a', 'Edited A V2')).toBe(false)
    expect(host.notes.map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['b', 'Edited B', undefined],
      ['a', 'Peer A V3', undefined]
    ])
    expect(shown(store).map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Edited A V2', undefined],
      ['b', 'Edited B', undefined]
    ])
    expect(hasUnpersistedDiffCommentEdit(OWNER, 'a')).toBe(true)
  })

  it('still saves unpersisted V2 when host holds only original V1', async () => {
    const a1 = note('a', 'Original A')
    const store = createStore([a1])
    host.notes = [a1]
    const guard = { isCurrent: () => true }
    const cleanupStarted = Promise.withResolvers<void>()
    const releaseCleanup = Promise.withResolvers<void>()
    host.gate = async (updates) => {
      if (updates.deliveredDiffCommentSnapshots) {
        cleanupStarted.resolve()
        await releaseCleanup.promise
        return
      }
      if (!updates.diffComments) {
        throw new Error('Authoritative host read unavailable')
      }
    }

    const clearing = store.getState().clearDeliveredDiffComments(OWNER, [a1], {
      requireHostConfirmation: true,
      guard
    })
    await cleanupStarted.promise
    const editingA = store.getState().updateDiffComment(OWNER, 'a', 'Edited A V2')
    host.dropNextAck = true
    releaseCleanup.resolve()

    expect(await clearing).toBe(false)
    expect(await editingA).toBe(false)
    host.notes = [a1]
    host.gate = null

    expect(await store.getState().updateDiffComment(OWNER, 'a', 'Edited A V2')).toBe(true)
    expect(host.notes.map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Edited A V2', undefined]
    ])
    expect(shown(store).map((entry) => [entry.id, entry.body, entry.sentAt])).toEqual([
      ['a', 'Edited A V2', undefined]
    ])
    expect(hasUnpersistedDiffCommentEdit(OWNER, 'a')).toBe(false)
  })
})
