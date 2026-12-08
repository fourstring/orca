import { AlertTriangle } from 'lucide-react'
import type {
  ChangelogData,
  IncomparableVersionWarning
} from '../../../../../shared/updater/update-status-types'
import { Button } from '../../ui/button'
import { NoticeCloseButton } from '../../ui/notice-close-button'
import { useAppStore } from '../../../store/index'
import { useTranslate } from '@/i18n/use-translate'
import { openAppHttpLink } from '@/lib/browser/navigation/app-http-link-open'
import { describeIncomparableVersionWarning } from './incomparable-version-copy'

function isAnimatedGif(url: string | undefined): boolean {
  return typeof url === 'string' && url.toLowerCase().endsWith('.gif')
}

/** A package manager owns this install: the release is real but Orca can never apply it here. */
function ExternallyManagedNote(): React.JSX.Element {
  const t = useTranslate()
  return (
    <p className="text-xs leading-relaxed text-muted-foreground">
      {t(
        'auto.components.UpdateCard.7f1a4c9e02',
        'Your system package manager installed Orca, so update it from there — Orca cannot install this release itself.'
      )}
    </p>
  )
}

function IncomparableVersionCallout({
  warning
}: {
  warning: IncomparableVersionWarning
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-md border border-status-warning-border bg-status-warning-background px-2.5 py-2 text-xs leading-relaxed text-status-warning-text"
    >
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span>{describeIncomparableVersionWarning(warning, t)}</span>
    </div>
  )
}

export function UpdateAvailableRichContent({
  release,
  releasesBehind,
  prefersReducedMotion,
  mediaFailed,
  mediaLoaded,
  onMediaError,
  onMediaLoad,
  onUpdate,
  onClose,
  externallyManaged = false,
  incomparableVersion
}: {
  release: NonNullable<ChangelogData['release']>
  releasesBehind: number | null
  prefersReducedMotion: boolean
  mediaFailed: boolean
  mediaLoaded: boolean
  onMediaError: () => void
  onMediaLoad: () => void
  onUpdate: () => void
  onClose: () => void
  externallyManaged?: boolean
  incomparableVersion?: IncomparableVersionWarning
}): React.JSX.Element {
  const t = useTranslate()
  const showMedia =
    release.mediaUrl && !mediaFailed && !(prefersReducedMotion && isAnimatedGif(release.mediaUrl))
  const isMultilineDescription = release.description.includes('\n')
  return (
    <div className="flex flex-col gap-3 p-4">
      <NoticeCloseButton
        label={t('auto.components.UpdateCard.318d3b4bc7', 'Dismiss update')}
        onClick={onClose}
      />
      <h3 className="text-sm font-semibold">
        {t('auto.components.UpdateCard.f58b5c57a6', 'New:')} {release.title}
      </h3>
      {showMedia && (
        <div className="relative overflow-hidden rounded-md">
          {!mediaLoaded && (
            <div
              className="w-full bg-muted/50 animate-pulse rounded-md"
              style={{ aspectRatio: '16/9' }}
            />
          )}
          <img
            src={release.mediaUrl}
            alt=""
            className={`w-full rounded-md ${mediaLoaded ? '' : 'absolute inset-0'}`}
            style={!mediaLoaded ? { visibility: 'hidden' } : undefined}
            onError={onMediaError}
            onLoad={onMediaLoad}
          />
        </div>
      )}
      <div
        className={
          isMultilineDescription ? 'max-h-56 overflow-y-auto scrollbar-sleek pr-1' : undefined
        }
      >
        <p
          className={
            isMultilineDescription
              ? 'text-xs leading-relaxed text-muted-foreground whitespace-pre-line'
              : 'text-sm text-muted-foreground'
          }
        >
          {release.description}
          {!isMultilineDescription && releasesBehind !== null && releasesBehind > 1 && (
            <>
              {' '}
              <button
                type="button"
                className="text-xs text-muted-foreground/70 underline hover:text-foreground inline cursor-pointer"
                onClick={(event) => openAppHttpLink(release.releaseNotesUrl, { event })}
              >
                {t(
                  'auto.components.UpdateCard.moreSinceLastUpdate',
                  '+{{count}} more since your last update',
                  { count: releasesBehind - 1 }
                )}
              </button>
            </>
          )}
        </p>
      </div>
      {incomparableVersion ? <IncomparableVersionCallout warning={incomparableVersion} /> : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button
          type="button"
          className="text-xs text-muted-foreground underline hover:text-foreground self-start cursor-pointer"
          onClick={(event) => openAppHttpLink(release.releaseNotesUrl, { event })}
        >
          {t('auto.components.UpdateCard.aad383aecc', 'Release notes')}
        </button>
        {isMultilineDescription && releasesBehind !== null && releasesBehind > 1 && (
          <button
            type="button"
            className="text-xs text-muted-foreground/70 underline hover:text-foreground cursor-pointer"
            onClick={(event) => openAppHttpLink(release.releaseNotesUrl, { event })}
          >
            {t(
              'auto.components.UpdateCard.moreSinceLastUpdate',
              '+{{count}} more since your last update',
              { count: releasesBehind - 1 }
            )}
          </button>
        )}
      </div>
      {externallyManaged ? (
        <ExternallyManagedNote />
      ) : (
        <Button
          variant={incomparableVersion ? 'outline' : 'default'}
          size="sm"
          onClick={onUpdate}
          className="w-full cursor-pointer"
        >
          {incomparableVersion
            ? t('updates.incomparable.updateAnyway', 'Update anyway')
            : t('auto.components.UpdateCard.ec8fe71cfc', 'Update')}
        </Button>
      )}
    </div>
  )
}

export function UpdateAvailableSimpleContent({
  version,
  releaseUrl,
  onUpdate,
  onClose,
  externallyManaged = false,
  incomparableVersion
}: {
  version: string
  releaseUrl?: string
  onUpdate: () => void
  onClose: () => void
  externallyManaged?: boolean
  incomparableVersion?: IncomparableVersionWarning
}): React.JSX.Element {
  const t = useTranslate()
  // The one-time tip carries the continuity note until seen; don't repeat it here.
  const reassuranceSeen = useAppStore((state) => state.updateReassuranceSeen)
  return (
    <div className="flex flex-col gap-2.5 p-3.5">
      <NoticeCloseButton
        label={t('auto.components.UpdateCard.318d3b4bc7', 'Dismiss update')}
        onClick={onClose}
      />
      <h3 className="text-sm font-semibold">
        {incomparableVersion
          ? t('updates.incomparable.title', 'Review Version Difference')
          : t('auto.components.UpdateCard.9abc59f814', 'Update Available')}
      </h3>
      <p className="text-sm text-muted-foreground">
        {t('auto.components.UpdateCard.05ad78a6d1', 'Orca v{{value0}} is ready.', {
          value0: version
        })}
      </p>
      {incomparableVersion ? <IncomparableVersionCallout warning={incomparableVersion} /> : null}
      {externallyManaged ? (
        <ExternallyManagedNote />
      ) : (
        !incomparableVersion &&
        reassuranceSeen && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t(
              'auto.components.UpdateCard.b1d867f4fb',
              "Your terminal sessions won't be interrupted during the update."
            )}
          </p>
        )
      )}
      {releaseUrl && (
        <button
          type="button"
          className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground self-start"
          onClick={(event) => openAppHttpLink(releaseUrl, { event })}
        >
          {t('auto.components.UpdateCard.44324ef542', 'Release notes')}
        </button>
      )}
      {!externallyManaged && (
        <Button
          variant={incomparableVersion ? 'outline' : 'default'}
          size="sm"
          onClick={onUpdate}
          className="mt-0.5 w-full cursor-pointer"
        >
          {incomparableVersion
            ? t('updates.incomparable.updateAnyway', 'Update anyway')
            : t('auto.components.UpdateCard.ec8fe71cfc', 'Update')}
        </Button>
      )}
    </div>
  )
}
