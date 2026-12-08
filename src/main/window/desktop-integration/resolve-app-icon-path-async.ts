import { access } from 'node:fs/promises'
import {
  CUSTOM_APP_ICON_ID,
  normalizeAppIconId
} from '../../../shared/app-lifecycle/identity/app-icon'
import { APP_ICON_PATHS } from './app-icon'
import { getCustomAppIconPath } from './custom-app-icon'

export async function resolveAppIconPathAsync(value: unknown): Promise<string> {
  const iconId = normalizeAppIconId(value)
  if (iconId === CUSTOM_APP_ICON_ID) {
    const customPath = getCustomAppIconPath()
    const exists = await access(customPath)
      .then(() => true)
      .catch(() => false)
    return exists ? customPath : APP_ICON_PATHS.classic
  }
  return APP_ICON_PATHS[iconId]
}
