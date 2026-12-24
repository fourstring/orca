import type { RuntimeHostStatusSnapshot } from '../../../shared/remote-runtime/host-status/runtime-host-status'
import type { RemoteServerLayoutTransport } from './remote-server-layout-types'
import type { RemoteServerUpstreamSession } from './remote-server-upstream-session'

export type RemoteWorkspaceRowLookupQuery = {
  readonly environmentId: string
  readonly workspaceKey: string
  readonly pairingRevision: number
  readonly runtimeId: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

export type RemoteWorkspaceRowLookupRow = {
  readonly exists: true
  readonly workspaceKey: string
  readonly isArchived: boolean
  readonly path: string
  readonly instanceId?: string
  readonly isFolder?: boolean
}

export type RemoteWorkspaceRowLookupResult =
  | { readonly status: 'found'; readonly row: RemoteWorkspaceRowLookupRow }
  | {
      readonly status:
        | 'not_found'
        | 'stale'
        | 'timeout'
        | 'unavailable'
        | 'cancelled'
        | 'unsupported'
    }

export type RemoteWorkspaceRowLookupFn = (
  query: RemoteWorkspaceRowLookupQuery
) => Promise<RemoteWorkspaceRowLookupResult>

function statusMatchesQuery(
  snapshot: RuntimeHostStatusSnapshot | null,
  pairingRevision: number,
  runtimeId: string
): boolean {
  return Boolean(
    snapshot &&
    !snapshot.retired &&
    snapshot.verification === 'verified' &&
    snapshot.transport === 'ready' &&
    snapshot.pairingRevision === pairingRevision &&
    snapshot.status?.runtimeId === runtimeId
  )
}

/** Fence an exact paired-host workspace lookup to the live session's pairing, runtime, stream generation, and epoch. */
export async function lookupRemoteWorkspaceRow(
  getTransport: () => RemoteServerLayoutTransport | null,
  pureClientEnvs: ReadonlyMap<
    string,
    { readonly pairingRevision: number; readonly identity: string }
  >,
  sessions: ReadonlyMap<string, RemoteServerUpstreamSession>,
  query: RemoteWorkspaceRowLookupQuery
): Promise<RemoteWorkspaceRowLookupResult> {
  if (query.signal?.aborted) {
    return { status: 'cancelled' }
  }
  const transport = getTransport()
  if (!transport) {
    return { status: 'stale' }
  }
  if (!transport.lookupWorkspaceRow) {
    return { status: 'unsupported' }
  }
  const expectedIdentity = `${query.pairingRevision}:${query.runtimeId}`
  const active = pureClientEnvs.get(query.environmentId)
  const session = sessions.get(query.environmentId)
  if (
    !active ||
    !session ||
    active.pairingRevision !== query.pairingRevision ||
    active.identity !== expectedIdentity ||
    session.statusIdentity !== expectedIdentity ||
    session.cache.status !== 'live' ||
    !statusMatchesQuery(
      transport.getStatus(query.environmentId),
      query.pairingRevision,
      query.runtimeId
    )
  ) {
    return { status: 'stale' }
  }
  const generation = session.streamGeneration
  const epoch = session.cache.epoch
  let result: RemoteWorkspaceRowLookupResult
  try {
    result = await transport.lookupWorkspaceRow(query)
  } catch {
    return { status: query.signal?.aborted ? 'cancelled' : 'unavailable' }
  }
  if (query.signal?.aborted || result.status === 'cancelled') {
    return { status: 'cancelled' }
  }
  if (result.status !== 'found') {
    return result
  }
  const currentActive = pureClientEnvs.get(query.environmentId)
  const currentSession = sessions.get(query.environmentId)
  if (
    getTransport() !== transport ||
    !currentActive ||
    currentSession !== session ||
    currentActive.pairingRevision !== query.pairingRevision ||
    currentActive.identity !== expectedIdentity ||
    currentSession.statusIdentity !== expectedIdentity ||
    currentSession.streamGeneration !== generation ||
    currentSession.cache.status !== 'live' ||
    currentSession.cache.epoch !== epoch ||
    !statusMatchesQuery(
      transport.getStatus(query.environmentId),
      query.pairingRevision,
      query.runtimeId
    )
  ) {
    return { status: 'stale' }
  }
  if (result.row.workspaceKey !== query.workspaceKey) {
    return { status: 'not_found' }
  }
  if (
    !result.row.path ||
    result.row.path.includes('\0') ||
    typeof result.row.isArchived !== 'boolean'
  ) {
    return { status: 'unavailable' }
  }
  return result
}
