import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, Loader2, Square } from 'lucide-react'
import { useInlineChatCommandSupport } from './inline-chat-floating-workspace-path'
import { isMacPlatform } from '@/components/native-chat/pane/routing/native-chat-shortcut'
import {
  agentChatPermissionModes,
  chatAsksNoApprovals,
  isNativeChatAgent,
  type NativeChatAgent
} from '../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import type { AgentSessionModelOption } from '../../../../shared/agent-session/options/model-catalog/agent-session-model-option'
import { isAgentInlineImagePath } from '../../../../shared/native-chat/input/composer/agent-inline-image-types'
import { lastVerifiedRuntimeStatus } from '../../../../shared/remote-runtime/host-status/runtime-host-status'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { NativeChatAttachButton } from '@/components/native-chat/composer/controls/NativeChatAttachButton'
import { NativeChatComposerPrimaryButton } from '@/components/native-chat/composer/controls/NativeChatComposerPrimaryButton'
import { nativeChatComposerPlaceholder } from '@/components/native-chat/composer/controls/native-chat-composer-placeholder'
import {
  NativeChatComposerPermissionPicker,
  NativeChatPermissionModePicker
} from '@/components/native-chat/session/options/controls/NativeChatPermissionModePicker'
import { NativeChatSessionOptionPickers } from '@/components/native-chat/session/options/controls/NativeChatSessionOptionPickers'
import type { useStructuredAgentSession } from '@/components/native-chat/session/structured/use-structured-agent-session'
import { InlineChatAttachmentChips } from './InlineChatAttachmentChips'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { useTranslate } from '@/i18n/use-translate'
import { structuredAgentLabel } from '@/lib/agent-session/launch/structured-agent-session-launch-label'
import {
  chatProviderAgents,
  useHostStructuredAgentsVersion
} from '@/runtime/native-chat/agent-catalogs/chat-provider-agents'
import { relearnHostStructuredAgents } from '@/runtime/native-chat/agent-catalogs/host-structured-agents'
import { structuredAgentAcceptsImages } from '@/runtime/native-chat/agent-catalogs/use-host-structured-agent'
import { readModelMenuCatalog } from '@/runtime/native-chat/model-catalogs/model-menu-catalog-read'
import { readRuntimeStatuses } from '@/store/slices/runtime-status/views/runtime-status-owner'
import { useAppStore } from '@/store'
import { changeInlineChatPaths } from '@/store/slices/inline-chat/inline-chat-composer-images'
import { useRuntimeHostStatusViewSelector } from '@/store/slices/runtime-status/views/use-runtime-status-view'
import type {
  InlineChatComposerState,
  InlineChatFloatingWindowState
} from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  inlineChatCommandError,
  rememberInlineChatSelection,
  submitInlineChat,
  updateInlineChatComposer
} from './inline-chat-send'
import { isInlineChatCurrent } from './inline-chat-floating-owner'

type ComposerProps = {
  win: InlineChatFloatingWindowState
  agent: NativeChatAgent
  target: RuntimeClientTarget
  blocked?: string | null
  controller?: ReturnType<typeof useStructuredAgentSession>
  editorRef?: React.RefObject<HTMLTextAreaElement | null>
}

function DraftModel({
  target,
  worktree,
  agent,
  model,
  disabled,
  onSelect
}: {
  target: RuntimeClientTarget
  worktree: string
  agent: NativeChatAgent
  model?: string
  disabled: boolean
  onSelect: (model?: string) => void
}): React.JSX.Element {
  const copy = getInlineChatCopy(useTranslate())
  const [open, setOpen] = useState(false)
  const [models, setModels] = useState<AgentSessionModelOption[]>([])
  useEffect(() => {
    if (!open) {
      return
    }
    const abort = new AbortController()
    const read = async () => {
      const scope = { agent, worktree, target }
      let result = await readModelMenuCatalog(scope, false, abort.signal)
      if (result?.listingInProgress || result?.waitExpired) {
        result = await readModelMenuCatalog(scope, true, abort.signal)
      }
      if (!abort.signal.aborted && result && result.origin !== 'unknown') {
        setModels(result.models)
      }
    }
    void read().catch(() => {
      if (!abort.signal.aborted) {
        setModels([])
      }
    })
    return () => abort.abort()
  }, [agent, open, target, worktree])
  return (
    <Select
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      value={model ? `model:${model}` : 'default'}
      onValueChange={(value) => onSelect(value === 'default' ? undefined : value.slice(6))}
    >
      <SelectTrigger size="xs" className="min-w-0 flex-1" aria-label={copy.modelDefault}>
        <SelectValue>
          {models.find((item) => item.id === model)?.label ?? model ?? copy.modelDefault}
        </SelectValue>
      </SelectTrigger>
      <SelectContent position="popper" side="top">
        <SelectItem value="default">{copy.modelDefault}</SelectItem>
        {models.map((item) => (
          <SelectItem key={item.id} value={`model:${item.id}`}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function InlineChatComposer({
  win,
  editorRef,
  agent,
  target,
  blocked,
  controller
}: ComposerProps): React.JSX.Element {
  const t = useTranslate()
  const copy = getInlineChatCopy(t)
  const localEditor = useRef<HTMLTextAreaElement>(null)
  const editor = editorRef ?? localEditor
  const alive = useRef(false)
  const [attachmentError, setAttachmentError] = useState(false)
  const input: InlineChatComposerState = win.composer ?? {
    text: '',
    paths: [],
    agent,
    permission: 'ask'
  }
  const pending = input.attempt?.pending === true
  const environmentId = target.kind === 'environment' ? target.environmentId : null
  const status = useRuntimeHostStatusViewSelector(environmentId, (entry) =>
    environmentId ? lastVerifiedRuntimeStatus(entry) : null
  )
  useHostStructuredAgentsVersion()
  const agents = chatProviderAgents(win.hostId, readRuntimeStatuses()).filter(isNativeChatAgent)
  const { registered, opensMcp } = useInlineChatCommandSupport(target, agent)
  const acceptsImages = structuredAgentAcceptsImages(registered, agent, controller?.acceptsImages)
  const support = agentChatPermissionModes(agent)
  const commandError = inlineChatCommandError(input.text, agent, controller, opensMcp)
  const paths = [...input.paths, ...(input.uploadedPaths ?? [])]
  const invalidImage = !acceptsImages && paths.some(isAgentInlineImagePath)
  const unavailable = !controller && !agents.includes(agent)
  const problem =
    commandError ??
    (attachmentError || invalidImage
      ? copy.attachmentFailed
      : (blocked ??
        input.attempt?.error ??
        input.error ??
        controller?.error ??
        (unavailable ? copy.agentUnavailable : null)))
  const disabled =
    pending ||
    unavailable ||
    Boolean(commandError) ||
    Boolean(blocked) ||
    controller?.sendOut ||
    invalidImage ||
    (!input.text.trim() && !paths.length)
  const stopping = controller?.canStop && (pending || (!input.text.trim() && !paths.length))
  const label = stopping
    ? t('components.native-chat.stop', 'Stop the agent')
    : pending
      ? copy.sending
      : t('components.native-chat.composer.send', 'Send')
  useEffect(() => {
    void relearnHostStructuredAgents(win.hostId, status?.capabilities, readRuntimeStatuses())
  }, [status, win.hostId])
  const initialOwner = useRef(win)
  useLayoutEffect(() => {
    alive.current = true
    const selection = initialOwner.current.composer?.selection
    const field = editor.current
    if (selection) {
      field?.setSelectionRange(selection.start, selection.end, selection.direction)
    }
    const remember = () => field && rememberInlineChatSelection(initialOwner.current, field)
    field?.addEventListener('selectionchange', remember)
    field?.addEventListener('select', remember)
    return () => {
      field?.removeEventListener('selectionchange', remember)
      field?.removeEventListener('select', remember)
      alive.current = false
    }
  }, [editor])
  const change = (patch: Partial<InlineChatComposerState>) => {
    if (!pending && alive.current) {
      setAttachmentError(false)
      updateInlineChatComposer(win, { ...input, ...patch, attempt: undefined, error: undefined })
    }
  }
  const attach = async () => {
    try {
      const paths = await window.api.shell.pickAttachments()
      if (paths.length && alive.current && isInlineChatCurrent(win)) {
        const current = useAppStore.getState().inlineChatFloatingWindow?.composer ?? input
        if (!current.attempt?.pending && current.agent === agent) {
          setAttachmentError(false)
          updateInlineChatComposer(win, changeInlineChatPaths(current, { add: paths }))
        }
      }
    } catch {
      if (alive.current) {
        setAttachmentError(true)
      }
    }
  }
  const submit = (alternate?: true) => {
    if (disabled || !alive.current) {
      return
    }
    void submitInlineChat(win, input, controller?.send, alternate, controller, opensMcp)
  }
  return (
    <div className="scrollbar-sleek mx-2 mb-2 flex max-h-full min-w-0 shrink-0 flex-col gap-1 overflow-y-auto rounded-md border border-border bg-card p-1.5 text-card-foreground">
      {problem && (
        <p
          className="scrollbar-sleek max-h-12 overflow-auto px-1 text-xs break-words text-destructive"
          role="alert"
        >
          {problem}
        </p>
      )}
      <InlineChatAttachmentChips
        paths={paths}
        disabled={pending}
        onRemove={(index) => change(changeInlineChatPaths(input, { remove: index }))}
      />
      <Textarea
        ref={editor}
        data-native-chat-prompt-editor="true"
        value={input.text}
        readOnly={pending}
        rows={2}
        variant="composer"
        className="max-h-28 min-h-10"
        aria-label={copy.openTooltip}
        placeholder={
          win.mode === 'draft'
            ? copy.openTooltip
            : nativeChatComposerPlaceholder(true, true, undefined, t)
        }
        onChange={(event) => change({ text: event.target.value, selection: undefined })}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            event.stopPropagation()
            if (!event.repeat) {
              submit((isMacPlatform() ? event.metaKey : event.ctrlKey) ? true : undefined)
            }
          }
        }}
      />
      <div className="flex min-w-0 items-center gap-1">
        <NativeChatAttachButton disabled={pending} onAttach={() => void attach()} />
        {controller ? (
          <>
            <div className="flex min-w-0 flex-1 overflow-hidden">
              <NativeChatSessionOptionPickers
                surface={controller.optionSurface}
                snapshot={controller.optionSnapshot}
                isWorking={controller.isWorking}
                focusComposer={() => editor.current?.focus({ preventScroll: true })}
              />
            </div>
            {!chatAsksNoApprovals(agent) && (
              <NativeChatComposerPermissionPicker
                agent={agent}
                surface={controller.optionSurface}
                snapshot={controller.optionSnapshot}
              />
            )}
          </>
        ) : (
          <>
            <Select
              value={agent}
              disabled={pending}
              onValueChange={(value) => {
                if (isNativeChatAgent(value)) {
                  change({ agent: value, model: undefined, permission: 'ask' })
                }
              }}
            >
              <SelectTrigger
                size="xs"
                className="min-w-0 flex-1"
                aria-label={t('components.agentSessionContinuation.selectAgent', 'Select an Agent')}
              >
                <SelectValue>{structuredAgentLabel(agent)}</SelectValue>
              </SelectTrigger>
              <SelectContent position="popper" side="top">
                {agents.map((item) => (
                  <SelectItem key={item} value={item}>
                    {structuredAgentLabel(item)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <DraftModel
              key={agent}
              target={target}
              worktree={win.worktree}
              agent={agent}
              model={input.model}
              disabled={pending}
              onSelect={(model) => change({ model })}
            />
            {support && (
              <NativeChatPermissionModePicker
                appearance="icon"
                agent={agent}
                modes={support.modes}
                current={input.permission}
                disabled={pending}
                onSelect={(permission) => change({ permission })}
              />
            )}
          </>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <NativeChatComposerPrimaryButton
              size="compact"
              aria-label={label}
              disabled={stopping ? controller?.stopPressed : disabled}
              onClick={(event) => {
                if (event.detail > 1) {
                  return
                }
                if (!stopping) {
                  submit((isMacPlatform() ? event.metaKey : event.ctrlKey) ? true : undefined)
                } else if (controller && isInlineChatCurrent(win)) {
                  void controller.stop()
                }
              }}
            >
              {stopping ? (
                <Square className="size-3.5 fill-current" />
              ) : pending ? (
                <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
              ) : (
                <ArrowUp className="size-4" />
              )}
            </NativeChatComposerPrimaryButton>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {label}
          </TooltipContent>
        </Tooltip>
      </div>
    </div>
  )
}
