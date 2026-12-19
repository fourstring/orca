import { defineFixture } from '../../../../component-fixtures/component-fixture'
import { SettingsSection } from '../../section-layout/SettingsSection'
import { RuntimeServersPageProvider } from '../runtime-servers-page-context'
import {
  RuntimeServerListHeader,
  type ManagedServerBatchHeaderInfo
} from '../server-rows/runtime-server-list-header'

function headerFixture(
  managedBatch: ManagedServerBatchHeaderInfo,
  width = 720
): ReturnType<typeof defineFixture> {
  return defineFixture({
    width,
    store: {
      remoteServerUpdates: new Map(),
      remoteServerUpdatesRunning: false
    },
    render: () => (
      <RuntimeServersPageProvider>
        <SettingsSection
          id="servers"
          forceVisible
          title="Remote Orca servers"
          description="Work on another machine from here."
          fullWidthDescriptionOnNarrow
        >
          <RuntimeServerListHeader managedBatch={managedBatch} />
        </SettingsSection>
      </RuntimeServersPageProvider>
    )
  })
}

export const updatesAvailable = headerFixture({
  totalCount: 3,
  outdatedCount: 2,
  running: false,
  completedCount: 0,
  runningTotalCount: 0
})

export const updating = headerFixture({
  totalCount: 3,
  outdatedCount: 2,
  running: true,
  completedCount: 1,
  runningTotalCount: 3
})

export const shortWidth = headerFixture(
  {
    totalCount: 3,
    outdatedCount: 2,
    running: false,
    completedCount: 0,
    runningTotalCount: 0
  },
  330
)

export const minimumWidth = headerFixture(
  {
    totalCount: 3,
    outdatedCount: 2,
    running: false,
    completedCount: 0,
    runningTotalCount: 0
  },
  276
)
