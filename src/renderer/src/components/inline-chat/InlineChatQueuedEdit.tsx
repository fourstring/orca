import { useLayoutEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import { remapInlineChatImageMarkers } from '@/store/slices/inline-chat/inline-chat-state-equality'
import { NativeChatAttachButton } from '@/components/native-chat/composer/controls/NativeChatAttachButton'
import {
  readNativeChatComposerDraft,
  updateNativeChatComposerDraft
} from '@/components/native-chat/drafts/native-chat-composer-draft-store'
import type { QueuedMessageInlineEditor } from '@/components/native-chat/queue/editing/native-chat-queued-edit-session'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { useTranslate } from '@/i18n/use-translate'
import type { InlineChatFloatingThreadWindowState } from '@/store/slices/inline-chat/inline-chat-store-types'
import { inlineChatAttachmentPaths, inlineChatMessage } from './inline-chat-submit-selection'
import { isInlineChatCurrent } from './inline-chat-floating-owner'
import { inlineChatCommandError } from './inline-chat-send'
import { useInlineChatCommandSupport } from './inline-chat-floating-workspace-path'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type { NativeChatAgent } from '../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import type { useStructuredAgentSession } from '@/components/native-chat/session/structured/use-structured-agent-session'

export function InlineChatAttachmentChips({
  paths,
  disabled,
  onRemove
}: {
  paths: readonly string[]
  disabled: boolean
  onRemove: (index: number) => void
}): React.JSX.Element | null {
  if (!paths.length) {
    return null
  }
  const occurrences = new Map<string, number>()
  const chips = paths.map((path) => {
    const occurrence = occurrences.get(path) ?? 0
    occurrences.set(path, occurrence + 1)
    return { path, key: `${path}:${occurrence}` }
  })
  return (
    <div className="scrollbar-sleek flex gap-1 overflow-x-auto">
      {chips.map(({ path, key }, index) => (
        <Button
          key={key}
          variant="secondary"
          size="xs"
          className="max-w-40"
          disabled={disabled}
          onClick={() => onRemove(index)}
        >
          <span className="truncate font-mono">{path.split(/[\\/]/).at(-1)}</span>
          <X className="size-3" />
        </Button>
      ))}
    </div>
  )
}

async function runQueuedEditAttachmentPick(args: {
  readonly run: () => Promise<void>
  readonly onError: () => void
  readonly onFinally: () => void
}): Promise<void> {
  try {
    await args.run()
  } catch {
    args.onError()
  } finally {
    args.onFinally()
  }
}

export function InlineChatQueuedEdit({
  editor,
  agent,
  target,
  controller,
  win,
  acceptsImages
}: {
  editor: QueuedMessageInlineEditor
  agent: NativeChatAgent
  target: RuntimeClientTarget
  controller: ReturnType<typeof useStructuredAgentSession>
  win: InlineChatFloatingThreadWindowState
  acceptsImages: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const copy = getInlineChatCopy(t)
  const [attaching, setAttaching] = useState(false)
  const [failed, setFailed] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)
  const scope = editor.draftScopeKey
  const { images } = readNativeChatComposerDraft(scope)
  const { opensMcp } = useInlineChatCommandSupport(target, agent)
  const commandError = inlineChatCommandError(editor.text, agent, controller, opensMcp)
  const busy = attaching || editor.acquiring || editor.saving
  const change = (text: string, nextImages = images) => {
    if (!busy && isInlineChatCurrent(win)) {
      updateNativeChatComposerDraft(
        scope,
        { text, images: nextImages, document: undefined },
        'immediate'
      )
    }
  }
  const canSave = !win.historyOnly && !busy && !commandError && editor.canSave
  const save = () => {
    if (
      canSave &&
      isInlineChatCurrent(win) &&
      !inlineChatCommandError(readNativeChatComposerDraft(scope).text, agent, controller, opensMcp)
    ) {
      editor.save()
    }
  }
  useLayoutEffect(() => {
    if (!editor.acquiring) {
      field.current?.focus({ preventScroll: true })
    }
  }, [editor.acquiring])
  const attach = async () => {
    setAttaching(true)
    setFailed(false)
    const active = () => Boolean(field.current?.isConnected && isInlineChatCurrent(win))
    await runQueuedEditAttachmentPick({
      run: async () => {
        const paths = await window.api.shell.pickAttachments()
        if (!active() || !paths.length) {
          return
        }
        const stored = await inlineChatAttachmentPaths(win, paths, active)
        if (!active()) {
          return
        }
        const message = inlineChatMessage(editor.text, stored)
        if (message.attachments.length && (!editor.imagesCapable || !acceptsImages)) {
          setFailed(true)
          return
        }
        updateNativeChatComposerDraft(
          scope,
          {
            text: message.text,
            document: undefined,
            images: [
              ...images,
              ...message.attachments.map(({ path }) => ({
                id: createNonSecureContextUuid(),
                path
              }))
            ]
          },
          'immediate'
        )
      },
      onError: () => setFailed(true),
      onFinally: () => setAttaching(false)
    })
  }
  return (
    <>
      {editor.imagesCapable && (
        <InlineChatAttachmentChips
          paths={images.map((image) => image.path)}
          disabled={busy}
          onRemove={(index) => {
            const remaining = images.filter((_, at) => at !== index)
            const text = remapInlineChatImageMarkers(
              editor.text,
              images.map(({ id }) => id),
              remaining.map(({ id }) => id)
            )
            change(text, remaining)
          }}
        />
      )}
      <Textarea
        ref={field}
        value={editor.text}
        aria-label={t('components.native-chat.queuedMessages.editingMessage', 'Editing message')}
        disabled={busy}
        onChange={(event) => change(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) {
            return
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            editor.cancel()
          } else if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            save()
          }
        }}
      />
      {(commandError || failed || editor.saveBlockedReason) && (
        <p role="alert" className="text-xs text-destructive">
          {commandError ?? (failed ? copy.attachmentFailed : editor.saveBlockedReason)}
        </p>
      )}
      <div className="flex items-center justify-end gap-1 pt-1">
        <NativeChatAttachButton disabled={busy} onAttach={() => void attach()} />
        <Button size="xs" variant="ghost" onClick={editor.cancel}>
          {t('common.cancel', 'Cancel')}
        </Button>
        <Button size="xs" disabled={!canSave} onClick={save}>
          {t('components.native-chat.queuedMessages.save', 'Save')}
        </Button>
      </div>
    </>
  )
}
