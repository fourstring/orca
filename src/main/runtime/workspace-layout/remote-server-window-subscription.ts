import type { WorkspaceShare } from '../../../shared/window-ownership/window-group-claims'
import type { WorkspaceLayoutStreamFrame } from '../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import type { createWindowShareFrames } from '../terminal/surface/window-layout-share-frames'

export type SubscribeRemoteWindowOptions = {
  readonly environmentId: string
  readonly subscriptionId: string
  readonly windowKey: string
  readonly wanted?: (key: string) => boolean
  readonly emit: (frame: WorkspaceLayoutStreamFrame) => void
  readonly onRefused?: (code: string) => void
  readonly refresh?: boolean
}

export type FanoutWindowOptions = Omit<
  SubscribeRemoteWindowOptions,
  'environmentId' | 'refresh'
> & {
  readonly deferInitialSnapshot?: boolean
}

export type WindowSubscription = Pick<
  FanoutWindowOptions,
  'subscriptionId' | 'windowKey' | 'emit' | 'onRefused'
> & {
  readonly shareOf: (key: string) => WorkspaceShare
  readonly drawn: Set<string>
  readonly shareFrames: ReturnType<typeof createWindowShareFrames>
  localSeq: number
  sentSnapshot: boolean
}
