import type {
  PendingViewStateQueryTab,
  TabViewStateHandoffV1
} from '../../../../../shared/window-ownership/tab-view-state-handoff'
import type { WorkspaceIdentity } from '../../../../../shared/window-ownership/window-claim-types'
import type { AddedFramedTabCandidate } from './tab-view-state-handoff-apply-meta'

const PENDING_QUERY_TIMEOUT_MS = 250

export type ViewArrival = { tabId: string; batch: symbol; navigated: boolean }

export function queryFramedTabViews(params: {
  added: readonly AddedFramedTabCandidate[]
  arrivals: Map<string, ViewArrival>
  keyOf: (display: WorkspaceIdentity, tabId: string) => string
  onHandoff: (handoff: TabViewStateHandoffV1) => void
  start: (key: string, candidate: AddedFramedTabCandidate) => boolean
  wait: (key: string, timer: ReturnType<typeof setTimeout>) => void
  done: (key: string) => void
}): void {
  const { added, arrivals, keyOf, onHandoff, start, wait, done } = params
  const query =
    typeof window === 'undefined' ? undefined : window.api?.ownership?.queryPendingViewStateHandoffs
  const batch = Symbol()
  const tabs: PendingViewStateQueryTab[] = []
  const isCurrent = (key: string) => arrivals.get(key)?.batch === batch
  const finish = (key: string) => {
    if (isCurrent(key)) {
      done(key)
    }
  }
  for (const candidate of added) {
    const { display, tab } = candidate
    const key = keyOf(display, tab.id)
    if (!start(key, candidate)) {
      continue
    }
    arrivals.set(key, { tabId: tab.id, batch, navigated: false })
    if (query) {
      wait(
        key,
        setTimeout(() => finish(key), PENDING_QUERY_TIMEOUT_MS)
      )
      tabs.push({ display, tabId: tab.id })
    }
  }
  if (!query || tabs.length === 0) {
    return
  }
  void query({ tabs })
    .then((result) => {
      if (result?.status === 'entries') {
        for (const handoff of result.handoffs) {
          const entries = handoff.entries.filter(({ ref }) =>
            isCurrent(keyOf(ref.display, ref.tabId))
          )
          if (entries.length > 0) {
            onHandoff({ ...handoff, entries })
          }
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      for (const { display, tabId } of tabs) {
        finish(keyOf(display, tabId))
      }
    })
}
