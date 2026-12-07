import { defineFixture } from '../../../component-fixtures/component-fixture'
import { NotificationCardStack } from '../../notifications/NotificationCardStack'
import { UpdateCard } from './UpdateCard'

export const available = defineFixture({
  width: 1280,
  store: {
    updateStatus: { state: 'available', version: '1.4.246', changelog: null },
    updateChangelog: null,
    updateCardCollapsed: false,
    dismissedUpdateVersion: null,
    updateReassuranceSeen: true
  },
  render: () => (
    <div className="h-[868px]">
      <NotificationCardStack>
        <UpdateCard />
      </NotificationCardStack>
    </div>
  )
})

export const incomparableVersionDecision = defineFixture({
  width: 1280,
  store: {
    updateStatus: {
      state: 'available',
      version: '1.4.220-custom.0.1.0',
      changelog: null,
      incomparableVersion: {
        currentVersion: '1.4.214-custom.0.2.0',
        currentUpstreamVersion: '1.4.214',
        currentProjectVersion: '0.2.0',
        targetVersion: '1.4.220-custom.0.1.0',
        targetUpstreamVersion: '1.4.220',
        targetProjectVersion: '0.1.0'
      }
    },
    updateChangelog: null,
    updateCardCollapsed: false,
    dismissedUpdateVersion: null,
    updateReassuranceSeen: true
  },
  render: () => (
    <div className="h-[868px]">
      <NotificationCardStack>
        <UpdateCard />
      </NotificationCardStack>
    </div>
  )
})
