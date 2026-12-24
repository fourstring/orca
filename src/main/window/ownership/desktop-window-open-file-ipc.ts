import type { ipcMain, IpcMainInvokeEvent } from 'electron'
import {
  explicitOpenFileListRequestSchema,
  explicitOpenFileRequestSchema,
  type ExplicitOpenFileListResult,
  type ExplicitOpenFileResult,
  type ExplicitOpenFileTarget,
  type ExplicitOpenRefusalReason
} from '../../../shared/window-ownership/window-open-file'
import type { WindowRouteQuery } from '../../../shared/window-ownership/window-request-route'
import type { WindowRefusal } from '../../../shared/window-ownership/window-request'
import type { DesktopWindowOwnershipIpcCore } from './desktop-window-ownership-draft-ipc'
import type { RequestDocument, WindowRequestBroker } from './window-request-broker'
import { createExplicitOpenClickTracker } from './desktop-window-open-file-bridge'

export { createBackendExplicitOpenBridge } from './desktop-window-open-file-bridge'

const mapWindowRefusal = (reason: WindowRefusal['reason']): ExplicitOpenRefusalReason =>
  reason === 'id_conflict' ? 'invalid_request' : reason

export type ExplicitOpenFileIpcDeps = {
  readonly core: DesktopWindowOwnershipIpcCore
  readonly broker: WindowRequestBroker
  readonly senderOf: (event: IpcMainInvokeEvent) => RequestDocument | null
  readonly docGenerationOf: (windowKey: string) => string | null
  readonly watchTargetWindow?: (
    windowKey: string,
    expectedDoc: string,
    onInvalidated: () => void
  ) => () => void
  readonly waitForOpenFileReady: (
    windowKey: string,
    expectedDoc: string,
    remainingMs: number,
    signal: AbortSignal
  ) => Promise<boolean>
  readonly prepareMinimizedTargetForNavigation?: (
    windowKey: string,
    expectedDoc: string
  ) => (() => void) | undefined
  readonly focusWindow: (windowKey: string, expectedDoc: string) => void
  readonly bindHandler: <Handler extends Parameters<typeof ipcMain.handle>[1]>(
    channel: string,
    handler: Handler
  ) => void
}

export function registerDesktopExplicitOpenFileIpc(deps: ExplicitOpenFileIpcDeps): void {
  const {
    core,
    broker,
    senderOf,
    docGenerationOf,
    watchTargetWindow,
    waitForOpenFileReady,
    prepareMinimizedTargetForNavigation,
    focusWindow,
    bindHandler
  } = deps
  let nextInternalRequestId = 1
  const beginClick = createExplicitOpenClickTracker()

  bindHandler(
    'ownership:listExplicitOpenFileWindows',
    async (event, raw: unknown): Promise<ExplicitOpenFileListResult> => {
      const source = senderOf(event)
      if (!source) {
        return { ok: false, reason: 'forbidden' }
      }
      const parsed = explicitOpenFileListRequestSchema.safeParse(raw)
      if (!parsed.success) {
        return { ok: false, reason: 'invalid_request' }
      }
      if (!core.listExplicitOpenWindows) {
        return { ok: false, reason: 'unsupported' }
      }
      const backend = core.windowRouteLifetime?.()
      const signal = backend ? AbortSignal.any([source.lifetime, backend]) : source.lifetime
      return core.listExplicitOpenWindows(
        {
          source: { windowKey: source.windowKey, doc: source.doc },
          origin: parsed.data.origin,
          display: parsed.data.display,
          file: parsed.data.file
        },
        signal
      )
    }
  )

  bindHandler(
    'ownership:openFileInWindow',
    async (event, raw: unknown): Promise<ExplicitOpenFileResult> => {
      const source = senderOf(event)
      if (!source) {
        return { status: 'notExecuted', reason: 'forbidden' }
      }
      const parsed = explicitOpenFileRequestSchema.safeParse(raw)
      if (!parsed.success) {
        return { status: 'notExecuted', reason: 'invalid_request' }
      }
      if (!core.commitExplicitOpenFile) {
        return { status: 'notExecuted', reason: 'unsupported' }
      }
      const { budgetMs, origin, display, file, target, position, resolution } = parsed.data
      const click = beginClick(source, budgetMs, core.windowRouteLifetime?.())
      const { opSignal, remaining, isStillCurrent, preCommitAbort, postCommitOutcome } = click
      const routeOrigin: WindowRouteQuery['origin'] =
        origin.display.workspaceKey !== display.workspaceKey && origin.sourceTabId
          ? { display: origin.display, sourceTabId: origin.sourceTabId, filePath: file.filePath }
          : undefined
      try {
        let resolvedTarget: ExplicitOpenFileTarget = target
        let expectedTargetDoc: string | undefined =
          resolution?.kind === 'reveal' ? resolution.holderDoc : undefined
        if (target.kind === 'window' && resolution?.kind !== 'reveal') {
          if (!isStillCurrent()) {
            return preCommitAbort()
          }
          const initialTargetDoc = docGenerationOf(target.windowKey)
          if (!initialTargetDoc) {
            return { status: 'notExecuted', reason: 'window_unavailable' }
          }
          expectedTargetDoc = initialTargetDoc
          const placement = await broker.dispatch(
            source,
            {
              v: 1,
              id: nextInternalRequestId++,
              budgetMs: Math.min(remaining(), 30000),
              op: 'openFile',
              display,
              windowKey: target.windowKey,
              action: { kind: 'placement' }
            },
            { origin: routeOrigin, expectedTargetDoc, signal: opSignal }
          )
          if (!isStillCurrent()) {
            return preCommitAbort()
          }
          if (docGenerationOf(target.windowKey) !== expectedTargetDoc) {
            return { status: 'notExecuted', reason: 'window_unavailable' }
          }
          if (placement.status === 'placement') {
            resolvedTarget = {
              kind: 'window',
              windowKey: target.windowKey,
              groupId: placement.groupId
            }
          } else if (placement.status === 'notExecuted' && placement.reason === 'owner_empty') {
            resolvedTarget = {
              kind: 'window',
              windowKey: target.windowKey,
              ownerEmpty: true
            }
          } else if (placement.status === 'notExecuted') {
            return { status: 'notExecuted', reason: mapWindowRefusal(placement.reason) }
          } else if (placement.status === 'unknown') {
            return { status: 'unknown', stage: 'dispatched', reason: placement.reason }
          } else {
            return { status: 'notExecuted', reason: 'invalid_request' }
          }
        }
        if (!isStillCurrent()) {
          return preCommitAbort()
        }
        const committed = await core.commitExplicitOpenFile(
          {
            source: { windowKey: source.windowKey, doc: source.doc },
            origin,
            display,
            file,
            target: resolvedTarget,
            ...(expectedTargetDoc ? { expectedTargetDoc } : {}),
            budgetMs: Math.min(remaining(), 30000),
            ...(resolution ? { resolution } : {})
          },
          opSignal
        )
        if (committed.status !== 'opened') {
          if (committed.status === 'conflict' && !isStillCurrent()) {
            return preCommitAbort()
          }
          return committed
        }
        const mutatedLayout = !committed.reused || resolution?.kind === 'move'
        const { targetDoc } = committed
        if (!isStillCurrent() || docGenerationOf(committed.windowKey) !== targetDoc) {
          return postCommitOutcome(mutatedLayout, 'window_unavailable')
        }
        const targetAbort = new AbortController()
        const unwatchTarget = watchTargetWindow?.(committed.windowKey, targetDoc, () =>
          targetAbort.abort()
        )
        const waitSignal = AbortSignal.any([opSignal, targetAbort.signal])
        try {
          if (display.hostId.startsWith('runtime:') && core.waitExplicitOpenTargetPublished) {
            const pubBudget = remaining()
            if (pubBudget <= 0) {
              return postCommitOutcome(mutatedLayout, 'timeout')
            }
            const published = await core.waitExplicitOpenTargetPublished(
              {
                display,
                windowKey: committed.windowKey,
                expectedDoc: targetDoc,
                timeoutMs: Math.min(pubBudget, 30000)
              },
              waitSignal
            )
            if (!published.ok) {
              return postCommitOutcome(mutatedLayout, published.reason)
            }
          }
          if (!isStillCurrent() || docGenerationOf(committed.windowKey) !== targetDoc) {
            return postCommitOutcome(mutatedLayout, 'window_unavailable')
          }
          const readyMs = remaining()
          if (readyMs <= 0) {
            return postCommitOutcome(mutatedLayout, 'timeout')
          }
          const ready = await waitForOpenFileReady(
            committed.windowKey,
            targetDoc,
            readyMs,
            waitSignal
          )
          const targetValid = () =>
            isStillCurrent() && docGenerationOf(committed.windowKey) === targetDoc
          const preBudget = remaining()
          if (!ready || preBudget <= 0 || !targetValid()) {
            return postCommitOutcome(
              mutatedLayout,
              preBudget <= 0 ? 'timeout' : 'window_unavailable'
            )
          }
          const releaseTarget = prepareMinimizedTargetForNavigation?.(
            committed.windowKey,
            targetDoc
          )
          try {
            const navBudget = remaining()
            if (navBudget <= 0 || !targetValid()) {
              return postCommitOutcome(
                mutatedLayout,
                navBudget <= 0 ? 'timeout' : 'window_unavailable'
              )
            }
            const nav = await broker.dispatch(
              source,
              {
                v: 1,
                id: nextInternalRequestId++,
                budgetMs: Math.min(navBudget, 30000),
                op: 'openFile',
                display,
                windowKey: committed.windowKey,
                action: {
                  kind: 'navigate',
                  view: committed.view,
                  ...(position ? { position } : {})
                }
              },
              { origin: routeOrigin, expectedTargetDoc: targetDoc, signal: waitSignal }
            )
            if (
              nav.status === 'completed' &&
              nav.stage === 'navigated' &&
              nav.tabId === committed.view.tabId
            ) {
              if (!targetValid()) {
                return postCommitOutcome(mutatedLayout, 'window_unavailable')
              }
              focusWindow(committed.windowKey, targetDoc)
              return {
                status: 'completed',
                stage: 'navigated',
                windowKey: committed.windowKey,
                groupId: committed.groupId,
                tabId: committed.view.tabId,
                entityId: committed.view.entityId,
                reused: committed.reused
              }
            }
            if (nav.status === 'unknown') {
              return { status: 'unknown', stage: 'dispatched', reason: nav.reason }
            }
            if (mutatedLayout) {
              return postCommitOutcome(true, 'window_unavailable')
            }
            return nav.status === 'notExecuted'
              ? { status: 'notExecuted', reason: mapWindowRefusal(nav.reason) }
              : { status: 'unknown', stage: 'dispatched', reason: 'unconfirmed' }
          } finally {
            releaseTarget?.()
          }
        } finally {
          unwatchTarget?.()
        }
      } finally {
        click.dispose()
      }
    }
  )
}
