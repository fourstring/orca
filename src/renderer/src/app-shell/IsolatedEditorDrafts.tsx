import { useState, useSyncExternalStore, type JSX } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { useTranslate } from '@/i18n/use-translate'
import {
  discardIsolatedDraft,
  isolatedDraftReviewOpen,
  isolatedDrafts,
  setIsolatedDraftReviewOpen,
  subscribeIsolatedDrafts,
  type IsolatedDraft
} from '@/runtime/workspace-layout/frames/editor-draft-quarantine'

export function IsolatedEditorDrafts(): JSX.Element | null {
  const drafts = useSyncExternalStore(subscribeIsolatedDrafts, isolatedDrafts)
  const open = useSyncExternalStore(subscribeIsolatedDrafts, isolatedDraftReviewOpen)
  const [index, setIndex] = useState(0)
  const [deleting, setDeleting] = useState<IsolatedDraft | null>(null)
  const translate = useTranslate()
  const current = drafts[index] ?? drafts[0]
  if (!current) {
    return null
  }
  const title = translate('editor.reviewDrafts', 'Review unsaved edits')
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setDeleting(null)
        setIsolatedDraftReviewOpen(next)
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" className="fixed bottom-8 right-4 z-40">
          {title} ({drafts.length})
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {translate(
              'editor.isolatedDraft',
              'These edits may not have transferred. This read-only copy exists only in this window. Check the original file and copy any edits you need. Discard each copy here before closing the window or quitting.'
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="break-all font-mono text-xs">
          {[current.environment, current.host, current.owner, current.path]
            .filter(Boolean)
            .join(' · ')}
        </div>
        <Textarea
          readOnly
          variant="code"
          className="h-48"
          aria-label={title}
          value={current.text}
          placeholder={translate('editor.emptyDraft', 'Empty draft')}
        />
        <DialogFooter>
          {drafts.length > 1 && (
            <Button
              variant="secondary"
              onClick={() => {
                setIndex((drafts.indexOf(current) + 1) % drafts.length)
                setDeleting(null)
              }}
            >
              {translate('editor.nextDraft', 'Next draft')}
            </Button>
          )}
          <Button
            variant={deleting === current ? 'destructive' : 'outline'}
            onClick={() => {
              if (deleting !== current) {
                setDeleting(current)
                return
              }
              setDeleting(null)
              setIndex(0)
              discardIsolatedDraft(current)
            }}
          >
            {deleting === current
              ? translate('editor.confirmDiscardCopy', 'Confirm discard')
              : translate('editor.discardCopy', 'Discard copy')}
          </Button>
          <Button
            onClick={async () => {
              setDeleting(null)
              try {
                await navigator.clipboard.writeText(current.text)
                toast.success(translate('editor.draftCopied', 'Draft copied'))
              } catch {
                toast.error(
                  translate(
                    'editor.draftCopyFailed',
                    'Could not copy. Select the text and copy it manually.'
                  )
                )
              }
            }}
          >
            {translate('editor.copyDraft', 'Copy draft')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
