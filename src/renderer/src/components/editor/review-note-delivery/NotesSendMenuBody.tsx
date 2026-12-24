import React, { Suspense } from 'react'
import { lazyWithRetry as lazy } from '@/app-shell/startup/lazy-with-retry'
import { NoteMenuDeliveryStatusSection } from '@/components/notes/delivery/NoteDeliveryStatusBanner'
import {
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger
} from '@/components/ui/dropdown-menu'
import { useTranslate } from '@/i18n/use-translate'
import type { DiffCommentDeliverySnapshot } from '@/store/slices/diff-comments/create-diff-comments-slice'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import type { NoteSourceRoutingMode } from '@/runtime/window-ownership/note-source'
import type { DesktopNoteMenuDelivery } from './DesktopNoteSendMenuItems'
import { NoteScopeMenuRow, preventAgentSendTargetOutsideDismiss } from './NotesSendMenuTrigger'
import type { FrozenScopeCapture } from './notes-send-menu-capture'
import type { ClassifiedNotesScope } from './notes-send-menu-scopes'

const ReviewNotesSendMenuContent = lazy(() =>
  import('./ReviewNotesSendMenuContent').then((module) => ({
    default: module.ReviewNotesSendMenuContent
  }))
)

export function NotesSendMenuBody<TNote extends DiffCommentDeliverySnapshot>({
  align,
  owner,
  worktreeId,
  groupId,
  sendableScopes,
  defaultScope,
  frozenCaptures,
  menuStatusScope,
  hasDeliverableNotes,
  routingMode,
  menuFooter,
  onOpenScopeTargetMode,
  canSendNotes,
  markDelivered,
  holdInFlight,
  desktopDeliveryForScope
}: {
  readonly align: 'start' | 'center' | 'end'
  readonly owner: DiffCommentOwner | null
  readonly worktreeId: string
  readonly groupId: string
  readonly sendableScopes: readonly ClassifiedNotesScope<TNote>[]
  readonly defaultScope: ClassifiedNotesScope<TNote> | null
  readonly frozenCaptures: ReadonlyMap<string, FrozenScopeCapture<TNote>>
  readonly menuStatusScope: ClassifiedNotesScope<TNote> | null
  readonly hasDeliverableNotes: boolean
  readonly routingMode: NoteSourceRoutingMode | null
  readonly menuFooter?: React.ReactNode
  readonly onOpenScopeTargetMode: (scope: ClassifiedNotesScope<TNote>) => void
  readonly canSendNotes: (notes: readonly TNote[]) => () => boolean
  readonly markDelivered: (notes: readonly TNote[]) => void
  readonly holdInFlight: (notes: readonly TNote[]) => (delivered: Promise<unknown>) => void
  readonly desktopDeliveryForScope: (
    scope: ClassifiedNotesScope<TNote> | null
  ) => DesktopNoteMenuDelivery | undefined
}): React.JSX.Element {
  const t = useTranslate()
  const singleScope = defaultScope ?? (sendableScopes.length === 1 ? sendableScopes[0] : null)
  const singleFrozen = singleScope ? frozenCaptures.get(singleScope.id) : undefined
  const singleNotes = singleFrozen?.notes ?? defaultScope?.notes ?? []
  const singlePrompt = singleFrozen?.prompt ?? ''
  const showSingleContent =
    Boolean(singleFrozen) || Boolean(defaultScope) || routingMode?.mode === 'desktop-unavailable'
  return (
    <DropdownMenuContent
      align={align}
      className="min-w-[220px]"
      onInteractOutside={preventAgentSendTargetOutsideDismiss}
      onPointerDownOutside={preventAgentSendTargetOutsideDismiss}
    >
      {menuStatusScope ? (
        <NoteMenuDeliveryStatusSection
          owner={owner}
          currentUnconfirmedCount={menuStatusScope.currentUnconfirmedCount}
          currentUnconfirmedReleases={menuStatusScope.currentUnconfirmedReleases}
          currentUnconfirmedStage={menuStatusScope.currentUnconfirmedStage}
          priorUnconfirmedReleases={menuStatusScope.priorUnconfirmedReleases}
          pendingCleanupCount={menuStatusScope.pendingCleanupCount}
          hasDeliverableNotes={hasDeliverableNotes}
        />
      ) : null}
      {sendableScopes.length > 1 ? (
        <>
          <DropdownMenuLabel>
            {t('auto.components.editor.NotesSendMenu.44dc5e60a6', 'Send notes')}
          </DropdownMenuLabel>
          {sendableScopes.map((scope) => {
            const frozen = frozenCaptures.get(scope.id)
            const scopeNotes = frozen?.notes ?? scope.notes
            const hasScopeStatus =
              scope.id !== menuStatusScope?.id &&
              (scope.currentUnconfirmedCount > 0 || scope.priorUnconfirmedReleases.length > 0)
            const canOpenSub = Boolean(frozen) || scope.notes.length > 0 || hasScopeStatus
            return (
              <DropdownMenuSub
                key={scope.id}
                onOpenChange={(open) => {
                  if (open) {
                    onOpenScopeTargetMode(scope)
                  }
                }}
              >
                <DropdownMenuSubTrigger
                  disabled={!canOpenSub}
                  className="[&>svg:last-child]:ml-0"
                  onPointerEnter={() => onOpenScopeTargetMode(scope)}
                  onFocus={() => onOpenScopeTargetMode(scope)}
                >
                  <NoteScopeMenuRow label={scope.label} count={scopeNotes.length} />
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent scrollable className="min-w-[180px]">
                  {hasScopeStatus ? (
                    <NoteMenuDeliveryStatusSection
                      owner={owner}
                      currentUnconfirmedCount={scope.currentUnconfirmedCount}
                      currentUnconfirmedReleases={scope.currentUnconfirmedReleases}
                      currentUnconfirmedStage={scope.currentUnconfirmedStage}
                      priorUnconfirmedReleases={scope.priorUnconfirmedReleases}
                      pendingCleanupCount={scope.pendingCleanupCount}
                      hasDeliverableNotes={scope.notes.length > 0}
                    />
                  ) : null}
                  {Boolean(frozen) ||
                  scope.notes.length > 0 ||
                  routingMode?.mode === 'desktop-unavailable' ? (
                    <Suspense fallback={null}>
                      <ReviewNotesSendMenuContent
                        worktreeId={worktreeId}
                        groupId={groupId}
                        prompt={frozen?.prompt ?? ''}
                        promptDelivery="submit-after-ready"
                        launchSource="notes_send"
                        canSendPrompt={canSendNotes(scopeNotes)}
                        onPromptDelivered={() => markDelivered(scopeNotes)}
                        onPromptHandedOff={holdInFlight(scopeNotes)}
                        desktopDelivery={desktopDeliveryForScope(scope)}
                      />
                    </Suspense>
                  ) : null}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )
          })}
        </>
      ) : showSingleContent ? (
        <Suspense fallback={null}>
          <ReviewNotesSendMenuContent
            worktreeId={worktreeId}
            groupId={groupId}
            prompt={singlePrompt}
            promptDelivery="submit-after-ready"
            launchSource="notes_send"
            canSendPrompt={canSendNotes(singleNotes)}
            onPromptDelivered={() => {
              if (singleNotes.length > 0) {
                markDelivered(singleNotes)
              }
            }}
            onPromptHandedOff={holdInFlight(singleNotes)}
            desktopDelivery={desktopDeliveryForScope(singleScope)}
          />
        </Suspense>
      ) : null}
      {menuFooter}
    </DropdownMenuContent>
  )
}
