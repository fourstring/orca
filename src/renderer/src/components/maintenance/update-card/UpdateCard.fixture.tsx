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

const CUSTOM_RELEASE_CHANGELOG = {
  release: {
    title: 'v1.4.214-custom.0.3.0',
    description: [
      '• editor: Enable full LSP semantic highlighting synced with Orca themes (Dark+, Light+, High Contrast, and Match Terminal).',
      '• updater: Display custom GitHub Release changelogs directly in the in-app update popup.',
      '• release: Automatically attach changelogs to GitHub Releases from CHANGELOG.md, merged PRs, or categorized commits.'
    ].join('\n'),
    releaseNotesUrl: 'https://github.com/fourstring/orca/releases/tag/v1.4.214-custom.0.3.0'
  },
  releasesBehind: 2
}

export const customReleaseChangelog = defineFixture({
  width: 1280,
  store: {
    updateStatus: {
      state: 'available',
      version: '1.4.214-custom.0.3.0',
      changelog: CUSTOM_RELEASE_CHANGELOG
    },
    updateChangelog: CUSTOM_RELEASE_CHANGELOG,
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
