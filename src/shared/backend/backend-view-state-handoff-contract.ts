import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import {
  isTabViewStateHandoff,
  isTabViewStateSettlement,
  isTabViewStateSnapshot,
  type PendingViewStateQueryResult,
  type TabViewStateHandoffV1,
  type TabViewStateSettlement,
  type TabViewStateSnapshotV1
} from '../window-ownership/tab-view-state-handoff'
import type { WorkspaceIdentity } from '../window-ownership/window-claims'

const s = () => z.string().min(1)
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const wsZ = () => z.custom<WorkspaceIdentity>(str)

export const tabViewStateSnapshotZ = () => z.custom<TabViewStateSnapshotV1>(isTabViewStateSnapshot)
export const tabViewStateHandoffZ = () => z.custom<TabViewStateHandoffV1>(isTabViewStateHandoff)
export const tabViewStateSettlementZ = () =>
  z.custom<TabViewStateSettlement>(isTabViewStateSettlement)

export const pendingViewStateQueryTabZ = () =>
  z.object({
    display: wsZ(),
    tabId: s()
  })

export const PendingViewStateQueryResultSchema = lazyZodSchema(() =>
  z.discriminatedUnion('status', [
    z.object({ status: z.literal('none') }),
    z.object({
      status: z.literal('entries'),
      handoffs: z.array(tabViewStateHandoffZ())
    })
  ])
)

export function parsePendingViewStateQueryResult(raw: unknown): PendingViewStateQueryResult {
  const parsed = PendingViewStateQueryResultSchema.safeParse(raw)
  return parsed.success ? parsed.data : { status: 'none' }
}
