import type React from 'react'
import { useState } from 'react'
import { normalizeGithubReleaseMirrorUrl } from '../../../../../../shared/updater/release-mirror'
import { Input } from '../../../ui/input'
import { Label } from '../../../ui/label'
import { useTranslate } from '@/i18n/use-translate'
import { nodeDistMirrorRefusalText } from '@/ssh/ssh-host-node-download-copy'

type MirrorDraft = { source: string; text: string; error: string | null }

type GithubReleaseMirrorSettingFieldProps = {
  value: string | undefined
  onCommit: (value: string) => void
}

/** Where Orca checks for and downloads app updates when github.com is unreachable. */
export function GithubReleaseMirrorSettingField({
  value,
  onCommit
}: GithubReleaseMirrorSettingFieldProps): React.JSX.Element {
  const t = useTranslate()
  const source = value ?? ''
  const [draft, setDraft] = useState<MirrorDraft>({ source, text: source, error: null })
  const current: MirrorDraft =
    draft.source === source ? draft : { source, text: source, error: null }
  if (current !== draft) {
    setDraft(current)
  }

  const commit = (): void => {
    const normalized = normalizeGithubReleaseMirrorUrl(current.text)
    if (!normalized.ok) {
      setDraft({ ...current, error: nodeDistMirrorRefusalText(normalized.reason) })
      return
    }
    setDraft({ source, text: normalized.value, error: null })
    if (normalized.value !== source) {
      onCommit(normalized.value)
    }
  }

  return (
    <div className="space-y-2">
      <Label htmlFor="settings-github-release-mirror-url">
        {t(
          'auto.components.settings.AdvancedNetworkSettingsSection.githubReleaseMirrorLabel',
          'Update Release Mirror'
        )}
      </Label>
      <Input
        id="settings-github-release-mirror-url"
        value={current.text}
        onChange={(e) => setDraft({ ...current, text: e.target.value, error: null })}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.currentTarget.blur()
          }
        }}
        placeholder={t(
          'auto.components.settings.AdvancedNetworkSettingsSection.githubReleaseMirrorPlaceholder',
          'https://mirror.example.com/github'
        )}
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        aria-invalid={current.error ? true : undefined}
        className="font-mono text-xs"
      />
      {current.error ? (
        <p className="text-xs text-destructive">{current.error}</p>
      ) : (
        <p className="text-xs text-muted-foreground">
          {t(
            'auto.components.settings.AdvancedNetworkSettingsSection.githubReleaseMirrorDescription',
            'Optional. Base prefix for a GitHub mirror serving <prefix>/<owner>/<repo>/releases/{latest,tag,download}. Leave empty to use github.com directly or ORCA_GITHUB_RELEASE_MIRROR.'
          )}
        </p>
      )}
    </div>
  )
}
