import {
  chatAsksNoApprovals,
  savedChatPermissionMode,
  agentChatPermissionModes
} from '../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import { structuredAgentSessionSendBody } from '../../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import { isStructuredAgentSessionHostCommand } from '../../../../shared/agent-session/view/structured-agent-session-composer'
import { NEW_COMMAND_AGENTS } from '../../../../shared/agent-session/view/structured-agent-session-slash-menu'
import { parseNativeChatSideChatDraft } from '../../../../shared/native-chat/input/commands/native-chat-side-chat-command'
import { parseNativeChatResumeDraft } from '@/components/native-chat/composer/pickers/use-native-chat-resume-command'
import { sendStructuredAgentSessionMessage } from '@/components/native-chat/session/structured/delivery/structured-agent-session-message-sender'
import type { useStructuredAgentSession } from '@/components/native-chat/session/structured/use-structured-agent-session'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import type { InlineChatCreateRequest } from '@/runtime/inline-chat/inline-chat-rpc-client'
import { requireInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import { useAppStore } from '@/store'
import {
  changeInlineChatComposer,
  settleInlineChatComposer
} from '@/store/slices/inline-chat/inline-chat-composer-lifetime'
import { createdThreadWindow } from '@/store/slices/inline-chat/inline-chat-created-window'
import type {
  InlineChatComposerState,
  InlineChatFloatingDraftWindowState,
  InlineChatFloatingThreadWindowState,
  InlineChatFloatingWindowState
} from '@/store/slices/inline-chat/inline-chat-store-types'
import { inlineChatOperationId, isInlineChatCurrent } from './inline-chat-floating-owner'
import * as submitSelection from './inline-chat-submit-selection'
import { extractInlineChatActionError } from './inline-chat-floating-fork-mutation'

export function updateInlineChatComposer(
  win: InlineChatFloatingWindowState,
  composer: InlineChatComposerState | undefined,
  settling?: string
): void {
  if (!settling && !isInlineChatCurrent(win)) {
    return
  }
  useAppStore.setState((state) =>
    changeInlineChatComposer(state, win, (current) => {
      if (!settling) {
        return current?.attempt?.pending || (win.mode === 'thread' && win.historyOnly)
          ? current
          : composer
      }
      return settleInlineChatComposer(current, composer, settling)
    })
  )
}

export function rememberInlineChatSelection(
  win: InlineChatFloatingWindowState,
  field: HTMLTextAreaElement
): void {
  const current = useAppStore.getState().inlineChatFloatingWindow?.composer
  const selection = current?.selection
  if (
    selection?.start === field.selectionStart &&
    selection.end === field.selectionEnd &&
    selection.direction === field.selectionDirection
  ) {
    return
  }
  if (!current || current.text !== field.value || current.attempt?.pending) {
    return
  }
  if (!isInlineChatCurrent(win)) {
    return
  }
  updateInlineChatComposer(win, {
    ...current,
    selection: {
      start: field.selectionStart,
      end: field.selectionEnd,
      direction: field.selectionDirection
    }
  })
}

type CommandSupport = Pick<
  ReturnType<typeof useStructuredAgentSession>,
  'threadGoal' | 'optionSnapshot' | 'accountUsage' | 'forkSupport'
>

export function inlineChatCommandError(
  text: string,
  agent: InlineChatComposerState['agent'],
  support?: CommandSupport,
  opensMcpPanel = false
): string | null {
  const command = text.trimStart()
  if (!command.startsWith('/')) {
    return null
  }
  if (
    parseNativeChatResumeDraft(command) !== null ||
    (support?.accountUsage && /^\/usage\s*$/i.test(command)) ||
    (support?.forkSupport === 'supported' &&
      (/^\/fork(?:\s|$)/i.test(command) || parseNativeChatSideChatDraft(command) !== null))
  ) {
    return getInlineChatCopy().commandDisabled
  }
  if (
    !isStructuredAgentSessionHostCommand(
      command,
      Boolean(support?.threadGoal?.hostChanges),
      agent,
      support?.optionSnapshot ?? [],
      opensMcpPanel
    )
  ) {
    return null
  }
  const copy = getInlineChatCopy()
  return /^\/clear(?:\s|$)/i.test(command) ||
    (NEW_COMMAND_AGENTS.has(agent) && /^\/new(?:\s|$)/i.test(command))
    ? copy.clearDisabled
    : copy.commandDisabled
}

function createRequest(
  win: InlineChatFloatingDraftWindowState,
  input: InlineChatComposerState,
  attempt: NonNullable<InlineChatComposerState['attempt']>,
  defer: boolean
): InlineChatCreateRequest {
  const modes = agentChatPermissionModes(input.agent)
  const selection = input.model ? { model: input.model } : undefined
  const { text, attachments } = submitSelection.inlineChatMessage(input.text, input.paths)
  return {
    clientOperationId: attempt.clientOperationId,
    worktree: win.worktree,
    agent: input.agent,
    ...(modes && !chatAsksNoApprovals(input.agent)
      ? { permissionMode: savedChatPermissionMode(modes, input.permission) }
      : {}),
    ...(selection ? { selection } : {}),
    ...(defer
      ? { title: input.text.trim().slice(0, 60) || undefined }
      : {
          firstMessage: {
            clientMessageId: attempt.clientMessageId,
            body: structuredAgentSessionSendBody(text, attachments),
            ...(selection ? { selection } : {})
          }
        }),
    ...(win.existingAnchorId
      ? { anchorId: win.existingAnchorId }
      : {
          filePath: win.filePath,
          ...(win.expectedIndexOid ? { expectedIndexOid: win.expectedIndexOid } : {}),
          viewTarget: win.viewTarget,
          range: win.range!,
          selectedRawText: win.selectedRawText,
          selectedVisibleText: win.selectedVisibleText,
          visibleTextOccurrence: win.visibleTextOccurrence,
          mdBlockStartLine: win.mdBlockStartLine,
          mdBlockEndLine: win.mdBlockEndLine,
          languageId: win.languageId,
          isDiffOriginalSide: win.isDiffOriginalSide,
          ...(win.dirtyBuffer ? { dirtyBuffer: win.dirtyBuffer } : {})
        })
  }
}

function sendToThread(
  win: InlineChatFloatingThreadWindowState,
  input: InlineChatComposerState,
  attempt: NonNullable<InlineChatComposerState['attempt']>,
  send?: ReturnType<typeof useStructuredAgentSession>['send'],
  alternate?: true
): void {
  const target = requireInlineChatRpcTarget(win.hostId)
  const compose = (paths: string[]) =>
    submitSelection.inlineChatMessage(input.text, [...paths, ...(input.uploadedPaths ?? [])])
  const { text, attachments } = compose(input.paths)
  const prepareAttachments =
    target.kind === 'environment' && input.paths.length
      ? async (_input: unknown, active: () => boolean) => {
          const paths = await submitSelection.inlineChatAttachmentPaths(win, input.paths, active)
          return compose(paths)
        }
      : undefined
  const onSettled = (outcome: string): void => {
    updateInlineChatComposer(
      win,
      outcome === 'returned' || outcome === 'dropped'
        ? {
            ...input,
            attempt: {
              ...attempt,
              pending: false,
              error: getInlineChatCopy().sendFailed
            }
          }
        : undefined,
      attempt.clientOperationId
    )
  }
  const request = { callerKeepsText: true as const, prepareAttachments, onSettled, alternate }
  if (send) {
    if (!send(text, attachments, request)) {
      throw new Error(getInlineChatCopy().sendFailed)
    }
    return
  }
  const sent = sendStructuredAgentSessionMessage({
    sessionId: win.sessionId,
    target,
    text,
    attachments,
    ...request,
    ...(input.model ? { selection: { model: input.model } } : {})
  })
  if (!sent) {
    throw new Error(getInlineChatCopy().sendFailed)
  }
  void sent.outcome.then(onSettled)
}

export async function submitInlineChat(
  win: InlineChatFloatingWindowState,
  input: InlineChatComposerState,
  send?: ReturnType<typeof useStructuredAgentSession>['send'],
  alternate?: true,
  support?: CommandSupport,
  opensMcpPanel = false
): Promise<void> {
  const state = useAppStore.getState()
  const current = state.inlineChatFloatingWindow
  if (
    !isInlineChatCurrent(win) ||
    (win.mode === 'draft' && !submitSelection.isCurrentInlineChatDraft(win)) ||
    (win.mode === 'thread' && win.historyOnly) ||
    current?.composer?.attempt?.pending ||
    inlineChatCommandError(input.text, input.agent, support, opensMcpPanel) ||
    (!input.text.trim() && !input.paths.length && !input.uploadedPaths?.length)
  ) {
    return
  }
  const attempt = {
    clientOperationId: input.attempt?.clientOperationId ?? inlineChatOperationId(),
    clientMessageId: input.attempt?.clientMessageId ?? inlineChatOperationId(),
    pending: true
  }
  updateInlineChatComposer(win, { ...input, attempt, error: undefined })
  let destination = win
  try {
    if (win.mode === 'draft') {
      const proof = await submitSelection.createContentProof(win)
      if (!submitSelection.canSubmitInlineChatDraft(win)) {
        return updateInlineChatComposer(win, input, attempt.clientOperationId)
      }
      const defer =
        input.paths.length > 0 && requireInlineChatRpcTarget(win.hostId).kind === 'environment'
      const request = { ...createRequest(win, input, attempt, defer), ...proof }
      const result = await state.createInlineChat(request, {
        hostId: win.hostId,
        draftId: win.draftId,
        composerId: win.composerId,
        resolutionKey: win.resolutionKey
      })
      if (!defer) {
        return
      }
      destination = { ...createdThreadWindow(win, result, win.resolutionKey), fileId: win.fileId }
      const thread = useAppStore.getState().inlineChatFloatingWindow
      if (
        thread?.mode !== 'thread' ||
        thread.hostId !== win.hostId ||
        thread.worktree !== win.worktree ||
        thread.sessionId !== result.thread.sessionId ||
        thread.threadId !== result.thread.threadId ||
        !thread.composer?.attempt?.pending ||
        thread.composer.attempt.clientOperationId !== attempt.clientOperationId ||
        thread.composer.attempt.clientMessageId !== attempt.clientMessageId ||
        thread.composerId !== win.composerId
      ) {
        throw new Error(getInlineChatCopy().attachmentNotSent)
      }
      destination = thread
    }
    if (
      destination.mode !== 'thread' ||
      destination.historyOnly ||
      !isInlineChatCurrent(destination)
    ) {
      throw new Error(getInlineChatCopy().sendFailed)
    }
    sendToThread(destination, input, attempt, send, alternate)
  } catch (error) {
    updateInlineChatComposer(
      destination,
      {
        ...input,
        attempt: {
          ...attempt,
          pending: false,
          error: extractInlineChatActionError(error) ?? getInlineChatCopy().sendFailed
        }
      },
      attempt.clientOperationId
    )
  }
}
