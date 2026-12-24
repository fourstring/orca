import type {
  BackendWindowHostAction,
  BackendWindowHostCoreCall,
  BackendWindowReleaseResult,
  BackendWindowTableRow
} from '../../shared/backend/backend-window-host-contract'
import type { HeldPtyInputSegment } from '../../shared/window-ownership/window-ownership-contracts'
import type { MainHeldPtyInputSegment } from '../ipc/pty/delivery/pty-window-holder-bridge'
import type {
  MainOwnershipReleaseResponse,
  WindowOwnershipWindowPort
} from '../runtime/window-ownership/window-ownership-ports'
import type { WindowOwnershipService } from '../runtime/window-ownership/window-ownership'

export function backendRowDocToken(row: BackendWindowTableRow | undefined): string | null {
  return row ? `${row.rendererId}:${row.docGeneration ?? 0}` : null
}

export function createBackendViewStateWindowPort(
  getTable: () => ReadonlyMap<string, BackendWindowTableRow>,
  send: (action: BackendWindowHostAction) => void
): Pick<WindowOwnershipWindowPort, 'getDocumentGeneration' | 'sendViewStateHandoff'> {
  return {
    getDocumentGeneration: (windowKey) => backendRowDocToken(getTable().get(windowKey)),
    sendViewStateHandoff: (windowKey, handoff) =>
      send({ type: 'viewStateHandoff', windowKey, handoff })
  }
}
export function notifyBackendDocGenerationChanges(
  own: WindowOwnershipService,
  prevTable: ReadonlyMap<string, BackendWindowTableRow>,
  nextTable: ReadonlyMap<string, BackendWindowTableRow>
): void {
  for (const [key, row] of nextTable) {
    const prev = prevTable.get(key)
    if (prev && (prev.rendererId !== row.rendererId || prev.docGeneration !== row.docGeneration)) {
      own.viewStateHandoff.clearStaleDocument(key, `${row.rendererId}:${row.docGeneration ?? 0}`)
    }
  }
}

export function handleBackendViewStateCoreCall(
  own: WindowOwnershipService,
  req: BackendWindowHostCoreCall
): { readonly handled: true; readonly result: unknown } | { readonly handled: false } {
  if (req.call === 'queryPendingViewStateHandoffs') {
    return {
      handled: true,
      result: own.viewStateHandoff.queryPending(
        req.args.windowKey,
        req.args.docGeneration,
        req.args.tabs
      )
    }
  }
  if (req.call === 'settleViewStateHandoff') {
    own.viewStateHandoff.settle(req.args.windowKey, req.args.docGeneration, req.args.settlement)
    return { handled: true, result: null }
  }
  if (req.call === 'clearStaleViewStateDocument') {
    own.viewStateHandoff.clearStaleDocument(req.args.windowKey, req.args.currentDoc)
    return { handled: true, result: null }
  }
  return { handled: false }
}

export function buildBackendReleaseResponse(
  data: NonNullable<BackendWindowReleaseResult>,
  rehydrate: (rendererId: number, segs: readonly HeldPtyInputSegment[]) => MainHeldPtyInputSegment[]
): MainOwnershipReleaseResponse {
  const { response: r, rendererId, sourceDoc } = data
  const heldInput = Object.fromEntries(
    Object.entries(r.heldInput).map(([id, segs]) => [id, rehydrate(rendererId, segs)])
  )
  return {
    transferId: r.transferId,
    heldInput,
    ...(r.flushIncomplete ? { flushIncomplete: true } : {}),
    ...(r.views && r.views.length > 0 ? { views: r.views } : {}),
    ...(sourceDoc ? { sourceDoc } : {})
  }
}
