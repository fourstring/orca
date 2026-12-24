import { z } from 'zod'
import type { ExecutionHostId } from '../execution-host/execution-host'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import {
  explicitOpenFileCommitCoreArgsZ,
  explicitOpenFileListCoreArgsZ,
  explicitOpenFileWaitPublishedCoreArgsZ
} from '../window-ownership/window-open-file'
import { windowRouteQueryZ } from '../window-ownership/window-request-route'
import { isTerminalInputKind } from '../terminal/input/terminal-input-kind'
import { isTerminalInputEncoding } from '../terminal/input/terminal-binary-input'
import type { BotFoldMove } from '../ui-chrome/bot-fold-carryover'
import {
  decodeWindowOwnershipPayload,
  parseExactHostId,
  parseWindowClaim
} from '../window-ownership/window-claim-codec'
import type {
  WindowOwnershipPayload,
  WindowOwnershipSnapshot,
  WorkspaceIdentity
} from '../window-ownership/window-claims'
import type {
  HeldPtyInputSegment,
  OwnershipMoveFailedNotice,
  OwnershipMovedNotice,
  OwnershipReleaseRequest,
  OwnershipReleaseResponse,
  WindowBoundsRect
} from '../window-ownership/window-ownership-contracts'
import type { BackendWindowOpenRequest } from './backend-window-open-request'
import {
  confirmDraftAdoptionZ,
  releaseDraftCleanZ,
  releaseDraftDirtyZ,
  releaseSettledNoticeZ
} from './backend-draft-handoff-contract'
import {
  pendingViewStateQueryTabZ,
  tabViewStateHandoffZ,
  tabViewStateSettlementZ,
  tabViewStateSnapshotZ
} from './backend-view-state-handoff-contract'

export {
  AcceptReleaseDraftsRequestSchema,
  ConfirmDraftAdoptionEntriesSchema,
  ConfirmDraftAdoptionResultSchema,
  QueryOrCancelReleaseRequestSchema,
  ReleaseHoldQueryResultSchema
} from './backend-draft-handoff-contract'
export {
  PendingViewStateQueryResultSchema,
  parsePendingViewStateQueryResult
} from './backend-view-state-handoff-contract'

/** Main-only control invoke channel for window host callbacks into backend ownership. */
export const BACKEND_WINDOW_HOST_CORE_CHANNEL = 'windowHost:core' as const

export type SerializableOwnershipReleaseResponse = OwnershipReleaseResponse

const s = () => z.string().min(1)
const u = () => z.number().int().nonnegative()
const nn = () => z.number().nonnegative()
const rec = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const strs = (v: unknown): boolean => Array.isArray(v) && v.every(str)
const snap = (v: unknown): v is WindowOwnershipSnapshot =>
  rec(v) && Array.isArray(v.claims) && rec(v.ownerByWorkspace)
const rect = (v: unknown): v is WindowBoundsRect =>
  rec(v) && [v.x, v.y, v.width, v.height].every(Number.isFinite)
const isOpen = (v: unknown): v is BackendWindowOpenRequest =>
  rec(v) &&
  ['project', 'bot', 'workspace', 'tab'].includes(String(v.kind)) &&
  str(v.windowKey) &&
  parseWindowClaim(v.primaryClaim) !== null
const isRel = (v: unknown): v is OwnershipReleaseRequest =>
  rec(v) && str(v.transferId) && strs(v.workspaces)
const isMoved = (v: unknown): v is OwnershipMovedNotice =>
  rec(v) && str(v.fromWindowKey) && str(v.toWindowKey) && strs(v.workspaces)
const isFail = (v: unknown): v is OwnershipMoveFailedNotice =>
  rec(v) && str(v.targetWindowKey) && typeof v.reason === 'string' && strs(v.workspaces)
const isBot = (v: unknown): v is BotFoldMove =>
  rec(v) &&
  str(v.fromWindowKey) &&
  str(v.toWindowKey) &&
  rec(v.bot) &&
  parseExactHostId(v.bot.hostId) !== null
const isPay = (v: unknown): v is WindowOwnershipPayload => decodeWindowOwnershipPayload(v) !== null
const isSegs = (v: unknown): v is HeldPtyInputSegment[] =>
  Array.isArray(v) &&
  v.every(
    (x) =>
      rec(x) &&
      str(x.data) &&
      isTerminalInputKind(x.inputKind) &&
      (!('encoding' in x) || x.encoding === undefined || isTerminalInputEncoding(x.encoding))
  )
const cz = <T>(fn: (v: unknown) => v is T) => z.custom<T>(fn)

const rowZ = () =>
  z.object({
    windowKey: s(),
    kind: z.enum(['main', 'project', 'bot', 'workspace', 'tab']),
    rendererId: u(),
    docGeneration: u().optional(),
    windowId: u(),
    crashed: z.boolean(),
    focused: z.boolean()
  })
const relRespZ = () =>
  z.object({
    transferId: s(),
    heldInput: z.record(z.string(), cz(isSegs)),
    flushIncomplete: z.boolean().optional(),
    views: z.array(tabViewStateSnapshotZ()).optional()
  })
const persistedRecordZ = () =>
  z.object({
    windowKey: z.string(),
    kind: z.enum(['main', 'project', 'bot', 'workspace', 'tab']),
    parentWindowKey: z.string().optional(),
    payload: z.unknown().optional()
  })
const restoredRecordZ = () =>
  z.object({
    windowKey: s(),
    kind: z.enum(['project', 'bot', 'workspace', 'tab']),
    payload: cz(isPay),
    title: z.string().nullable()
  })

export const BackendWindowVisibilityStateSchema = lazyZodSchema(() =>
  z.object({
    live: z.boolean(),
    visible: z.boolean(),
    focused: z.boolean(),
    battery: z.boolean(),
    reconnected: z.boolean().optional(),
    windows: z.array(rowZ()).default([])
  })
)
export type BackendWindowVisibilityState = z.infer<typeof BackendWindowVisibilityStateSchema>
export type BackendWindowTableRow = BackendWindowVisibilityState['windows'][number]
export const BackendWindowOpenResultSchema = lazyZodSchema(() =>
  z.object({ ok: z.boolean(), row: rowZ().optional() })
)
export const BackendWindowReleaseResultSchema = lazyZodSchema(() =>
  z.object({ response: relRespZ(), rendererId: u(), sourceDoc: s().optional() }).nullable()
)
export type BackendWindowReleaseResult = z.infer<typeof BackendWindowReleaseResultSchema>
export const WindowOwnershipSnapshotSchema = lazyZodSchema(() => cz(snap))
export const BackendWindowRestoreResultSchema = lazyZodSchema(() =>
  z.object({ restorable: z.array(restoredRecordZ()) })
)
export type BackendWindowRestoreResult = z.infer<typeof BackendWindowRestoreResultSchema>

export const BackendWindowHostActionSchema = lazyZodSchema(() =>
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('open'), request: cz(isOpen), title: z.string().nullable() }),
    z.object({ type: z.literal('openMain') }),
    z.object({
      type: z.literal('revealEditor'),
      windowKey: s(),
      target: z.object({
        worktreeId: s(),
        tabId: s(),
        executionHostId: z.custom<ExecutionHostId>((value) => parseExactHostId(value) !== null)
      })
    }),
    z.object({
      type: z.literal('focus'),
      windowKey: s(),
      mode: z.enum(['focus', 'show-inactive'])
    }),
    z.object({ type: z.literal('destroy'), windowKey: s() }),
    z.object({ type: z.literal('close'), windowKey: s() }),
    z.object({ type: z.literal('release'), windowKey: s(), request: cz(isRel), timeoutMs: nn() }),
    z.object({
      type: z.literal('heldInputSettled'),
      rendererId: u(),
      ackId: s(),
      accepted: z.boolean()
    }),
    z.object({ type: z.literal('releaseAborted'), windowKey: s(), transferId: s() }),
    z.object({
      type: z.literal('releaseSettled'),
      windowKey: s(),
      notice: releaseSettledNoticeZ()
    }),
    z.object({
      type: z.literal('viewStateHandoff'),
      windowKey: s(),
      handoff: tabViewStateHandoffZ()
    }),
    z.object({ type: z.literal('moved'), windowKey: s(), notice: cz(isMoved) }),
    z.object({ type: z.literal('moveFailed'), windowKey: s(), notice: cz(isFail) }),
    z.object({ type: z.literal('changed'), snapshot: cz(snap) }),
    z.object({ type: z.literal('botMoves'), moves: z.array(cz(isBot)).readonly() }),
    z.object({
      type: z.literal('payload'),
      windowKey: s(),
      payload: cz(isPay).optional(),
      parentWindowKey: s().optional()
    })
  ])
)
export type BackendWindowHostAction = z.infer<typeof BackendWindowHostActionSchema>

export const BackendWindowHostCoreCallSchema = lazyZodSchema(() =>
  z.discriminatedUnion('call', [
    z.object({
      call: z.literal('closing'),
      args: z.object({ windowKey: s(), bounds: cz(rect).nullable() })
    }),
    z.object({ call: z.literal('snapshot') }),
    z.object({ call: z.literal('otherWindowTabs'), args: z.object({ askingWindowKey: s() }) }),
    z.object({ call: z.literal('settled') }),
    z.strictObject({ call: z.literal('windowRoute'), args: windowRouteQueryZ() }),
    z.strictObject({
      call: z.literal('listExplicitOpenWindows'),
      args: explicitOpenFileListCoreArgsZ()
    }),
    z.strictObject({
      call: z.literal('commitExplicitOpenFile'),
      args: explicitOpenFileCommitCoreArgsZ()
    }),
    z.strictObject({
      call: z.literal('waitExplicitOpenTargetPublished'),
      args: explicitOpenFileWaitPublishedCoreArgsZ()
    }),
    z.object({ call: z.literal('waitReady'), args: z.object({ windowKey: s(), timeoutMs: nn() }) }),
    z.object({
      call: z.literal('lateHeldInput'),
      args: z.object({
        ptyId: s(),
        segments: cz(isSegs),
        allowedWorkspaces: z.array(z.custom<WorkspaceIdentity>(str)),
        rendererId: u()
      })
    }),
    z.object({
      call: z.literal('restore'),
      args: z.object({ records: z.array(persistedRecordZ()) })
    }),
    z.object({
      call: z.literal('finishRestore'),
      args: z.object({ registeredWindowKeys: z.array(s()) })
    }),
    z.object({
      call: z.literal('quitFreeze'),
      args: z.object({ frozen: z.boolean() })
    }),
    z.object({
      call: z.literal('rendererGone'),
      args: z.object({ windowKey: s(), rendererId: u().nullable() })
    }),
    z.object({
      call: z.literal('acceptReleaseDrafts'),
      args: z.object({
        windowKey: s(),
        transferId: s(),
        entries: z.array(z.discriminatedUnion('kind', [releaseDraftDirtyZ(), releaseDraftCleanZ()]))
      })
    }),
    z.object({
      call: z.literal('confirmDraftAdoption'),
      args: z.object({
        windowKey: s(),
        entries: z.array(confirmDraftAdoptionZ())
      })
    }),
    z.object({
      call: z.literal('queryOrCancelRelease'),
      args: z.object({
        windowKey: s(),
        transferId: s(),
        cancelIfStuck: z.boolean().optional()
      })
    }),
    z.object({
      call: z.literal('queryPendingViewStateHandoffs'),
      args: z.object({
        windowKey: s(),
        docGeneration: s(),
        tabs: z.array(pendingViewStateQueryTabZ())
      })
    }),
    z.object({
      call: z.literal('settleViewStateHandoff'),
      args: z.object({
        windowKey: s(),
        docGeneration: s(),
        settlement: tabViewStateSettlementZ()
      })
    }),
    z.object({
      call: z.literal('clearStaleViewStateDocument'),
      args: z.object({
        windowKey: s(),
        currentDoc: s()
      })
    })
  ])
)
export type BackendWindowHostCoreCall = z.infer<typeof BackendWindowHostCoreCallSchema>
