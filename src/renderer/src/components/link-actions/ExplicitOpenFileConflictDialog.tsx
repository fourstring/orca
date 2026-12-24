import { useEffect, useState, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { useTranslate } from '@/i18n/use-translate'
import { appStoreActions } from '@/store/actions'
import {
  getActiveExplicitOpenFileConflict,
  settleExplicitOpenFileConflict,
  subscribeExplicitOpenFileConflict,
  type ExplicitOpenFileConflictChoice,
  type ExplicitOpenFileConflictPrompt
} from './explicit-open-file-conflict-store'

export function ExplicitOpenFileConflictDialog(): React.JSX.Element | null {
  const t = useTranslate()
  const active = useSyncExternalStore(
    subscribeExplicitOpenFileConflict,
    getActiveExplicitOpenFileConflict,
    () => null
  )
  const [displayed, setDisplayed] = useState<ExplicitOpenFileConflictPrompt | null>(active)
  if (active && active !== displayed) {
    setDisplayed(active)
  }
  const setBlockingSurface = appStoreActions.setContextualToursBlockingSurfaceVisible
  useEffect(() => {
    setBlockingSurface(active !== null)
    return () => setBlockingSurface(false)
  }, [active, setBlockingSurface])

  if (!displayed) {
    return null
  }
  const settle = (choice: ExplicitOpenFileConflictChoice): void => {
    if (active) {
      settleExplicitOpenFileConflict(active, choice)
    }
  }
  const holderLabel =
    displayed.holderWindowNumber === 1
      ? displayed.holderTitle
      : t('linkActions.openInWindow.windowLabel', 'Window {{number}} \u00b7 {{title}}', {
          number: displayed.holderWindowNumber,
          title: displayed.holderTitle
        })

  return (
    <Dialog open={active !== null} onOpenChange={(open) => !open && settle('cancel')}>
      <DialogContent
        size="confirm"
        overlayClassName="!z-[140]"
        className="!z-[150]"
        data-explicit-open-conflict-dialog
      >
        <DialogHeader>
          <DialogTitle>
            {t('linkActions.openInWindow.conflictTitle', 'File is already open in another window')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'linkActions.openInWindow.conflictDescription',
              '{{file}} is currently open in {{holder}}. Choose whether to reveal it there or move its related views to {{target}} without splitting edits.',
              { file: displayed.fileName, holder: holderLabel, target: displayed.targetLabel }
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="scrollbar-sleek max-h-40 space-y-1 overflow-y-auto rounded-md border border-border bg-muted/40 p-2 text-xs">
          {displayed.relatedTabs.map((tab) => (
            <div
              key={tab.tabId}
              className="flex items-center justify-between gap-2"
              data-conflict-tab-id={tab.tabId}
            >
              <span className="min-w-0 flex-1 truncate text-foreground" title={tab.label}>
                {tab.label}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-secondary-foreground">
                  {tab.kind === 'diff'
                    ? t('linkActions.openInWindow.diffTab', 'Diff')
                    : t('linkActions.openInWindow.editorTab', 'Editor')}
                </span>
                {tab.isDirty ? (
                  <span className="rounded bg-accent px-1.5 py-0.5 text-[10px] font-medium text-accent-foreground">
                    {t('linkActions.openInWindow.unsaved', 'Unsaved')}
                  </span>
                ) : null}
              </span>
            </div>
          ))}
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            data-conflict-action="cancel"
            onClick={() => settle('cancel')}
          >
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            data-conflict-action="reveal"
            onClick={() => settle('reveal')}
          >
            {t('linkActions.openInWindow.revealInOriginal', 'Reveal in {{holder}}', {
              holder: holderLabel
            })}
          </Button>
          <Button size="sm" autoFocus data-conflict-action="move" onClick={() => settle('move')}>
            {t('linkActions.openInWindow.moveToTarget', 'Move to {{target}}', {
              target: displayed.targetLabel
            })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
