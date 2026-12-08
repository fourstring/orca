import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getUserPluginsDir } from '../../../../src/main/plugins/discovery/plugin-discovery'
import { installPluginFromLocalPath } from '../../../../src/main/plugins/installation/plugin-install'
import { pluginPanelTabKey } from '../../../../src/shared/plugins/frames/plugin-tab-key'
import { PLUGIN_SCHEMA_NEWEST_SINCE } from '../../../../src/shared/plugins/installation/plugin-host-version'
import { getE2ECompletedOnboardingProfile } from './e2e-completed-onboarding-profile'

export const HOSTILE_PANEL_CONTRIBUTION_ID = 'hostile'
export const HOSTILE_PANEL_TITLE = 'Hostile Fixture'

const HOSTILE_PANEL_FIXTURE_DIR = path.join(
  process.cwd(),
  'examples',
  'plugins',
  'test-fixtures',
  'hostile-panel'
)

export type SeededE2ETestPlugin = {
  readonly pluginKey: string
  readonly panelId: string
  readonly panelTitle: string
  readonly panelTabKey: `plugin:${string}`
  readonly consentFingerprint: string
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function seedE2ETestPlugin(userDataDir: string): Promise<SeededE2ETestPlugin> {
  mkdirSync(userDataDir, { recursive: true })
  const installed = await installPluginFromLocalPath({
    pluginsDir: getUserPluginsDir(userDataDir),
    sourcePath: HOSTILE_PANEL_FIXTURE_DIR,
    hostVersion: PLUGIN_SCHEMA_NEWEST_SINCE
  })
  if (!installed.ok) {
    throw new Error(`Failed to install hostile-panel E2E fixture plugin: ${installed.error}`)
  }

  const profilePath = path.join(userDataDir, 'orca-data.json')
  const parsedExisting: unknown = existsSync(profilePath)
    ? JSON.parse(readFileSync(profilePath, 'utf8'))
    : getE2ECompletedOnboardingProfile()
  const baseProfile: Record<string, unknown> = isJsonRecord(parsedExisting)
    ? parsedExisting
    : getE2ECompletedOnboardingProfile()

  const existingSettings = isJsonRecord(baseProfile.settings) ? baseProfile.settings : {}
  const existingConsents = isJsonRecord(existingSettings.pluginConsents)
    ? existingSettings.pluginConsents
    : {}
  const existingDisabled = Array.isArray(existingSettings.disabledPlugins)
    ? existingSettings.disabledPlugins.filter(
        (entry): entry is string => typeof entry === 'string' && entry !== installed.pluginKey
      )
    : []

  const nextProfile: Record<string, unknown> = {
    ...baseProfile,
    settings: {
      ...existingSettings,
      pluginSystemEnabled: true,
      experimentalPluginIsolatedFrames: true,
      disabledPlugins: existingDisabled,
      pluginConsents: {
        ...existingConsents,
        [installed.pluginKey]: installed.consentFingerprint
      }
    }
  }
  writeFileSync(profilePath, `${JSON.stringify(nextProfile, null, 2)}\n`)

  return {
    pluginKey: installed.pluginKey,
    panelId: HOSTILE_PANEL_CONTRIBUTION_ID,
    panelTitle: HOSTILE_PANEL_TITLE,
    panelTabKey: pluginPanelTabKey(installed.pluginKey, HOSTILE_PANEL_CONTRIBUTION_ID),
    consentFingerprint: installed.consentFingerprint
  }
}
