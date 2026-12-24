import type { ipcMain, IpcMainInvokeEvent } from 'electron'
import { canonicalExecutionHostId } from '../../../shared/execution-host/execution-host'
import { workspaceIdentityOf } from '../../../shared/window-ownership/window-claims'
import {
  OWNERSHIP_CONFIRM_CLEANED_NOTES_CHANNEL,
  OWNERSHIP_QUERY_NOTE_RESERVATIONS_CHANNEL,
  OWNERSHIP_RELEASE_UNCONFIRMED_NOTES_CHANNEL,
  noteReservationMutationRequestSchema,
  noteReservationQueryRequestSchema,
  noteReservationReleaseRequestSchema,
  resolveVerifiedNoteOwnerKey,
  type NoteReservationDisplay,
  type NoteReservationMutationResult,
  type NoteReservationQueryResult,
  type NoteReservationRefusalReason,
  type NoteReservationsChangedNotice
} from '../../../shared/window-ownership/window-note-reservation'
import type { DesktopWindowOwnershipIpcCore } from './desktop-window-ownership-draft-ipc'
import type {
  NoteReservationChangeEvent,
  WindowNoteReservationTable
} from './window-note-reservations'
import type { RequestDocument } from './window-request-replies'

const SHARE_CHECK_TIMEOUT_MS = 5000

export type NoteReservationIpcDocument = RequestDocument & {
  sendNoteReservationNotice(notice: NoteReservationsChangedNotice): void
}

export type NoteReservationControllerDeps = {
  readonly core: Pick<
    DesktopWindowOwnershipIpcCore,
    'resolveWindowRoute' | 'windowRouteLifetime' | 'ownerOf' | 'isWindowClosing'
  >
  readonly reservations: WindowNoteReservationTable
  readonly listDocuments: () => Iterable<NoteReservationIpcDocument>
  readonly documentOf: (windowKey: string) => NoteReservationIpcDocument | undefined
}

export type DesktopNoteReservationController = {
  readonly query: (
    source: NoteReservationIpcDocument | null,
    raw: unknown
  ) => Promise<NoteReservationQueryResult>
  readonly releaseUnconfirmed: (
    source: NoteReservationIpcDocument | null,
    raw: unknown
  ) => Promise<NoteReservationMutationResult>
  readonly confirmCleaned: (
    source: NoteReservationIpcDocument | null,
    raw: unknown
  ) => Promise<NoteReservationMutationResult>
  readonly dispose: () => void
}

type ShareCheckResult =
  | { readonly ok: true; readonly targets: readonly { windowKey: string; doc: string }[] }
  | { readonly ok: false; readonly reason: NoteReservationRefusalReason }

type ScopedPayload = { ownerKey: string; display: NoteReservationDisplay }
type SafeParseSchema<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false }
}
type AuthorizedPayload<T> =
  | { ok: true; data: T }
  | { ok: false; reason: NoteReservationRefusalReason }

export function createDesktopNoteReservationController(
  deps: NoteReservationControllerDeps
): DesktopNoteReservationController {
  const { core, reservations, listDocuments, documentOf } = deps
  const disposed = new AbortController()
  const pendingNotices = new Map<string, NoteReservationChangeEvent>()
  const inFlightNotices = new Set<string>()

  const isLiveDocument = (doc: NoteReservationIpcDocument): boolean =>
    !doc.lifetime.aborted &&
    documentOf(doc.windowKey) === doc &&
    !core.isWindowClosing(doc.windowKey) &&
    doc.isCurrent()

  const verifyShare = async (
    source: NoteReservationIpcDocument,
    display: NoteReservationDisplay
  ): Promise<ShareCheckResult> => {
    if (disposed.signal.aborted || !core.resolveWindowRoute) {
      return { ok: false, reason: 'unsupported' }
    }
    if (!isLiveDocument(source)) {
      return { ok: false, reason: 'window_unavailable' }
    }
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), SHARE_CHECK_TIMEOUT_MS)
    timer.unref?.()
    const backend = core.windowRouteLifetime?.()
    const signal = AbortSignal.any([
      disposed.signal,
      source.lifetime,
      timeout.signal,
      ...(backend ? [backend] : [])
    ])
    try {
      const route = await core.resolveWindowRoute(
        {
          source: { windowKey: source.windowKey, doc: source.doc },
          display,
          intent: { op: 'listNoteTargets' }
        },
        signal
      )
      if (disposed.signal.aborted || signal.aborted || !isLiveDocument(source)) {
        return { ok: false, reason: 'window_unavailable' }
      }
      return route.ok ? { ok: true, targets: route.targets } : { ok: false, reason: route.reason }
    } catch {
      return { ok: false, reason: 'window_unavailable' }
    } finally {
      clearTimeout(timer)
    }
  }

  const dispatchScopedNotice = async (event: NoteReservationChangeEvent): Promise<void> => {
    if (disposed.signal.aborted || !core.resolveWindowRoute) {
      return
    }
    const liveDocs = [...listDocuments()].filter(isLiveDocument)
    if (liveDocs.length === 0) {
      return
    }
    const ownerWindowKey = core.ownerOf(
      workspaceIdentityOf(event.display.hostId, event.display.workspaceKey)
    )
    const orderedDocs = [
      ...liveDocs.filter((doc) => doc.windowKey === ownerWindowKey),
      ...liveDocs.filter((doc) => doc.windowKey !== ownerWindowKey)
    ]
    const recipients = new Map<string, string>()
    for (const doc of orderedDocs) {
      if (disposed.signal.aborted) {
        return
      }
      if (recipients.has(doc.windowKey)) {
        continue
      }
      const verified = await verifyShare(doc, event.display)
      if (!verified.ok) {
        continue
      }
      recipients.set(doc.windowKey, doc.doc)
      for (const target of verified.targets) {
        recipients.set(target.windowKey, target.doc)
      }
      break
    }
    if (disposed.signal.aborted || recipients.size === 0) {
      return
    }
    const notice: NoteReservationsChangedNotice = {
      v: 1,
      display: event.display,
      revision: event.revision
    }
    for (const [windowKey, verifiedDoc] of recipients) {
      const current = documentOf(windowKey)
      if (current && current.doc === verifiedDoc && isLiveDocument(current)) {
        try {
          current.sendNoteReservationNotice(notice)
        } catch {
          // Ignore disconnected renderers during scoped notification delivery.
        }
      }
    }
  }

  const drainNotices = async (scopeKey: string): Promise<void> => {
    inFlightNotices.add(scopeKey)
    try {
      while (!disposed.signal.aborted) {
        const next = pendingNotices.get(scopeKey)
        if (!next) {
          return
        }
        pendingNotices.delete(scopeKey)
        await dispatchScopedNotice(next)
      }
    } finally {
      inFlightNotices.delete(scopeKey)
    }
  }

  const unsubscribe = reservations.onChanged((event) => {
    if (disposed.signal.aborted) {
      return
    }
    const host = canonicalExecutionHostId(event.display.hostId) ?? event.display.hostId
    const scopeKey = workspaceIdentityOf(host, event.display.workspaceKey)
    pendingNotices.set(scopeKey, event)
    if (!inFlightNotices.has(scopeKey)) {
      void drainNotices(scopeKey)
    }
  })

  const authorize = async <T extends ScopedPayload>(
    source: NoteReservationIpcDocument | null,
    raw: unknown,
    schema: SafeParseSchema<T>
  ): Promise<AuthorizedPayload<T>> => {
    if (!source) {
      return { ok: false, reason: 'forbidden' }
    }
    const parsed = schema.safeParse(raw)
    if (!parsed.success) {
      return { ok: false, reason: 'invalid_request' }
    }
    if (resolveVerifiedNoteOwnerKey(parsed.data.ownerKey, parsed.data.display) === null) {
      return { ok: false, reason: 'owner_mismatch' }
    }
    const verified = await verifyShare(source, parsed.data.display)
    if (!verified.ok) {
      return { ok: false, reason: verified.reason }
    }
    return { ok: true, data: parsed.data }
  }

  return {
    query: async (source, raw) => {
      const auth = await authorize(source, raw, noteReservationQueryRequestSchema)
      return auth.ok ? reservations.query(auth.data) : auth
    },
    releaseUnconfirmed: async (source, raw) => {
      const auth = await authorize(source, raw, noteReservationReleaseRequestSchema)
      return auth.ok ? reservations.releaseUnconfirmed(auth.data) : auth
    },
    confirmCleaned: async (source, raw) => {
      const auth = await authorize(source, raw, noteReservationMutationRequestSchema)
      return auth.ok ? reservations.confirmCleaned(auth.data) : auth
    },
    dispose: () => {
      disposed.abort()
      unsubscribe()
      pendingNotices.clear()
      inFlightNotices.clear()
    }
  }
}

export type DesktopNoteReservationIpcDeps = NoteReservationControllerDeps & {
  readonly senderOf: (event: IpcMainInvokeEvent) => NoteReservationIpcDocument | null
  readonly bindHandler: <Handler extends Parameters<typeof ipcMain.handle>[1]>(
    channel: string,
    handler: Handler
  ) => void
}

export function registerDesktopNoteReservationIpc(deps: DesktopNoteReservationIpcDeps): () => void {
  const controller = createDesktopNoteReservationController(deps)
  deps.bindHandler(OWNERSHIP_QUERY_NOTE_RESERVATIONS_CHANNEL, (event, raw: unknown) =>
    controller.query(deps.senderOf(event), raw)
  )
  deps.bindHandler(OWNERSHIP_RELEASE_UNCONFIRMED_NOTES_CHANNEL, (event, raw: unknown) =>
    controller.releaseUnconfirmed(deps.senderOf(event), raw)
  )
  deps.bindHandler(OWNERSHIP_CONFIRM_CLEANED_NOTES_CHANNEL, (event, raw: unknown) =>
    controller.confirmCleaned(deps.senderOf(event), raw)
  )
  return () => controller.dispose()
}
