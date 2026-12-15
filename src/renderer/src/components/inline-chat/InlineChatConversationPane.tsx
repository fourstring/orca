import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { NativeChatReplySource } from '@/components/native-chat/composer/reply/native-chat-reply-context'
import type { NativeChatAgent } from '../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import { pendingPromptsAllUnanswerableHere } from '../../../../shared/agent-session/requests/prompts/agent-session-approval-subject'
import type { ResolvedInlineChatThread } from '../../../../shared/inline-chat/inline-chat-types'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { LinkActionPopover } from '@/components/link-actions/LinkActionPopover'
import { NATIVE_CHAT_APPEARANCE_ROOT_CLASS } from '@/components/native-chat/appearance/native-chat-appearance-style'
import { useNativeChatStoreAppearanceStyle } from '@/components/native-chat/appearance/use-native-chat-store-appearance-style'
import { NativeChatPromptSlotNotices } from '@/components/native-chat/composer/controls/NativeChatComposerNotices'
import {
  withNativeChatReplyContext,
  nativeChatReplyExcerpt
} from '@/components/native-chat/composer/reply/native-chat-reply-quote'
import { NativeChatReplyActionContext } from '@/components/native-chat/messages/actions/NativeChatReplyAction'
import {
  NativeChatInstallSlot,
  nativeChatInstallSlotState,
  useNativeChatInstallSlot
} from '@/components/native-chat/host-access/NativeChatInstallSlot'
import { useNativeChatHostOutage } from '@/components/native-chat/host-access/use-native-chat-host-outage'
import { useNativeChatHostOutageNotice } from '@/components/native-chat/host-access/use-native-chat-host-outage-notice'
import { useNativeChatHostSendGate } from '@/components/native-chat/host-access/use-native-chat-host-send-gate'
import { NativeChatLinkProviders } from '@/components/native-chat/links/actions/NativeChatLinkProviders'
import { useRecheckNativeChatFileLinksWhenTurnEnds } from '@/components/native-chat/links/actions/use-native-chat-file-link-existence'
import { useNativeChatLinkActions } from '@/components/native-chat/links/actions/use-native-chat-link-actions'
import {
  NativeChatForkContext,
  NativeChatForkedFromContext
} from '@/components/native-chat/messages/actions/native-chat-fork-context'
import { structuredAgentSessionReadFailureNotice } from '@/components/native-chat/messages/notices/structured-agent-session-read-failure-notice'
import {
  NativeChatDock,
  NativeChatDockTranscript
} from '@/components/native-chat/pane/dock/NativeChatDock'
import { NativeChatViewTabContext } from '@/components/native-chat/pane/ownership/native-chat-view-memory'
import { NativeChatStructuredPromptCard } from '@/components/native-chat/prompts/NativeChatStructuredPromptCard'
import { useStructuredPromptResponseHold } from '@/components/native-chat/prompts/use-structured-prompt-response-hold'
import { NativeChatQueuedMessageList } from '@/components/native-chat/queue/NativeChatQueuedMessageList'
import { NativeChatQueuedEditHandBackContext } from '@/components/native-chat/queue/editing/native-chat-queued-edit-draft'
import { nativeChatQueueFollowUps } from '../../../../shared/native-chat/input/composer/native-chat-follow-up-behavior'
import { useAppStore } from '@/store'
import {
  changeInlineChatComposer,
  recoverInlineChatEdit
} from '@/store/slices/inline-chat/inline-chat-composer-lifetime'
import { useStructuredAgentSessionHostExecution } from '@/components/native-chat/session/status/structured-agent-session-status-hooks'
import { useStructuredAgentSessionDeliveryNotices } from '@/components/native-chat/session/structured/delivery/use-structured-agent-session-delivery-notices'
import { useStructuredAgentSession } from '@/components/native-chat/session/structured/use-structured-agent-session'
import { useStructuredChatLiveSession } from '@/components/native-chat/session/structured/use-structured-chat-live-session'
import { cancelStructuredPrompt } from '@/components/native-chat/session/structured/writes/native-chat-structured-stop-controls'
import { NativeChatSubagentSheetLayer } from '@/components/native-chat/subagents/NativeChatSubagentSheetLayer'
import { NativeChatSubagentTranscripts } from '@/components/native-chat/subagents/NativeChatSubagentTranscripts'
import { useStructuredNativeChatSubagents } from '@/components/native-chat/subagents/use-structured-native-chat-subagents'
import { openNativeChatSubagent } from '@/components/native-chat/subagents/native-chat-open-subagent'
import {
  NativeChatWorkerChipHost,
  NativeChatWorkerChipSlot
} from '@/components/native-chat/tools/tasks/dock/worker-chip-slot'
import { useTranslate } from '@/i18n/use-translate'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { structuredAgentLabel } from '@/lib/agent-session/launch/structured-agent-session-launch-label'
import { useManagedRuntimeInstall } from '@/runtime/hosts/installation/use-managed-runtime-install'
import { getRuntimeEnvironmentRevision } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import type { InlineChatFloatingWindowState } from '@/store/slices/inline-chat/inline-chat-store-types'
import { InlineChatComposer } from './InlineChatComposer'
import { inlineChatBoundaryKey } from './inline-chat-floating-owner'
import { useInlineChatForkSurface } from './inline-chat-floating-fork-mutation'
import { updateInlineChatComposer } from './inline-chat-send'
import { InlineChatQueuedEdit } from './InlineChatQueuedEdit'

export type InlineChatConversationProps = {
  win: InlineChatFloatingWindowState
  needsSelection: boolean
  agent: NativeChatAgent
  thread: ResolvedInlineChatThread | null
  target: RuntimeClientTarget
  path: string
  pendingFork: string | null
  onFork: (itemId: string) => Promise<void>
  onSource: (sessionId: string) => void
}

function DraftPane({
  win,
  needsSelection,
  agent,
  target,
  blocked
}: InlineChatConversationProps & { blocked: string | null }): React.JSX.Element {
  const copy = getInlineChatCopy(useTranslate())
  const observation = useManagedRuntimeInstall(target, agent, true)
  const slot = nativeChatInstallSlotState(observation, 'strip')
  return (
    <>
      <div className="scrollbar-sleek min-h-0 flex-1 overflow-auto p-3">
        <div className="truncate font-mono text-xs text-chat-foreground-faint">{win.filePath}</div>
        {win.mode === 'draft' && (
          <pre className="mt-2 font-mono text-chat-code break-words whitespace-pre-wrap text-chat-foreground">
            {win.selectedVisibleText ?? win.selectedRawText}
          </pre>
        )}
      </div>
      <NativeChatInstallSlot
        install={{ slot, signIn: null }}
        agentLabel={structuredAgentLabel(agent)}
      />
      <InlineChatComposer
        win={win}
        agent={agent}
        target={target}
        blocked={
          blocked ??
          (needsSelection ? copy.selectionRequired : null) ??
          (slot.kind === 'install'
            ? copy.agentUnavailable
            : slot.kind === 'reserved'
              ? copy.state.working
              : null)
        }
      />
    </>
  )
}

function ThreadPane(
  props: InlineChatConversationProps & {
    thread: ResolvedInlineChatThread
    blocked: string | null
    reachable: boolean
  }
): React.JSX.Element {
  const { agent, target, win, path, thread, onSource, blocked, reachable } = props
  const { sessionId, isForeignWorktree } = thread
  const readOnly = isForeignWorktree || (win.mode === 'thread' && win.historyOnly)
  const agentLabel = structuredAgentLabel(agent)
  const paneKey = `inline-chat:${inlineChatBoundaryKey(win)}`
  const answerInputRef = useRef<HTMLTextAreaElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const execution = useStructuredAgentSessionHostExecution(sessionId, target)
  const queueFollowUps = useAppStore((state) => nativeChatQueueFollowUps(state.settings))
  const controller = useStructuredAgentSession({
    queueFollowUps,
    sessionId,
    target,
    agent,
    isVisible: true,
    composerScopeKey: paneKey,
    hostStopping: execution.stopping,
    hostOptionStamp: execution.optionStamp,
    providerStarting: execution.phase === 'starting',
    providerRunning: execution.phase === 'ready'
  })
  const session = useStructuredChatLiveSession(
    controller,
    controller.status === 'ready' ? 'known' : 'reading',
    sessionId,
    agent,
    reachable
  )
  const install = useNativeChatInstallSlot(
    { agent, target, isVisible: !readOnly, sessionId },
    agentLabel,
    'strip',
    execution.phase === 'ready' || Boolean(controller.turnId)
  )
  const fork = useInlineChatForkSurface(props, controller)
  const subagents = useStructuredNativeChatSubagents({
    sessionId,
    target,
    paneKey,
    isVisible: !readOnly,
    controller
  })
  useEffect(() => () => openNativeChatSubagent(paneKey, null), [paneKey])
  const promptResponse = useStructuredPromptResponseHold(controller.respond)
  const prompt = pendingPromptsAllUnanswerableHere(controller.prompts)
    ? null
    : (controller.prompts[0] ?? null)
  const deliveryNotices = useStructuredAgentSessionDeliveryNotices({
    pending: controller.pending,
    submissions: controller.submissions,
    journalItems: controller.journalItems,
    agentName: agentLabel
  })
  const imageRuntimeContext = useMemo(
    () => ({
      target,
      worktreeId: win.worktreeId,
      worktreePath: path,
      expectedExecutionHostId: 'local' as const,
      ...(target.kind === 'environment'
        ? {
            expectedEnvironmentPairingRevision: getRuntimeEnvironmentRevision(target.environmentId)
          }
        : {})
    }),
    [target, path, win.worktreeId]
  )
  useRecheckNativeChatFileLinksWhenTurnEnds(controller.isWorking)
  const failure =
    controller.status === 'error'
      ? structuredAgentSessionReadFailureNotice(controller.readRefusal)
      : null
  const latestSource = useRef(onSource)
  useLayoutEffect(() => {
    latestSource.current = onSource
  }, [onSource])
  const openSource = useCallback((id: string) => latestSource.current(id), [])
  const composerId = win.composerId
  const reply = useCallback(
    (source: NativeChatReplySource) => {
      const current = useAppStore.getState().inlineChatFloatingWindow
      if (
        current?.mode !== 'thread' ||
        current.historyOnly ||
        current.composerId !== composerId ||
        current.sessionId !== sessionId ||
        current.composer?.attempt?.pending
      ) {
        return
      }
      const quote = withNativeChatReplyContext(
        '',
        { author: source.author, excerpt: nativeChatReplyExcerpt(source.text) },
        agentLabel
      )
      updateInlineChatComposer(current, {
        agent,
        paths: [],
        permission: 'ask',
        ...current.composer,
        text: `${quote}\n\n${current.composer?.text ?? ''}`,
        attempt: undefined,
        error: undefined,
        selection: undefined
      })
      editor.current?.focus({ preventScroll: true })
    },
    [agent, agentLabel, sessionId, composerId]
  )
  return (
    <NativeChatSubagentSheetLayer
      {...subagents.layer}
      stop={readOnly ? undefined : subagents.layer.stop}
    >
      <NativeChatDockTranscript>
        <NativeChatWorkerChipHost chip={readOnly ? null : subagents.chip}>
          <NativeChatReplyActionContext
            value={
              readOnly || prompt || failure?.final || win.composer?.attempt?.pending ? null : reply
            }
          >
            <NativeChatForkContext value={fork}>
              <NativeChatForkedFromContext value={openSource}>
                <NativeChatSubagentTranscripts
                  paneKey={paneKey}
                  find={{ isOpen: false, query: '' }}
                  session={session}
                  journalItems={controller.journalItems}
                  journalSubmissions={controller.submissions}
                  journalLatestTurn={controller.latestTurn}
                  journalHostWork={controller.hostWork}
                  subagentRoster={controller.subagentRoster}
                  railOutline={controller.railOutline}
                  isVisible
                  isWorking={controller.isWorking}
                  expandSignal={false}
                  workingStartedAt={controller.workingStartedAt}
                  settledTurns={controller.settledTurns}
                  awaitingInput={prompt ? 'shown' : null}
                  turnActivity={controller.turnActivity}
                  stopping={controller.stopPressed || execution.stopping}
                  structuredAttachments
                  runtimeContext={imageRuntimeContext}
                  deliveryNotices={deliveryNotices}
                  workerChip={<NativeChatWorkerChipSlot />}
                />
              </NativeChatForkedFromContext>
            </NativeChatForkContext>
          </NativeChatReplyActionContext>
        </NativeChatWorkerChipHost>
      </NativeChatDockTranscript>
      <NativeChatDock>
        {failure && (
          <p role="alert" className="px-3 py-2 text-xs text-destructive">
            {failure.text}
          </p>
        )}
        {!readOnly && (
          <>
            {subagents.dock}
            {subagents.pairedAsks}
            {subagents.promptSlot(
              <NativeChatStructuredPromptCard
                key={prompt ? `${prompt.itemId}:${prompt.revision}` : undefined}
                prompt={prompt}
                promptResponse={promptResponse}
                onCancel={() => cancelStructuredPrompt(controller, prompt)}
                shouldFocus={false}
                answerInputRef={answerInputRef}
              />
            )}
            <NativeChatQueuedMessageList
              controller={controller.queuedMessages}
              chatWorktreeId={null}
              agentName={agentLabel}
              steerHeld={execution.stopping || !reachable}
              editAttachTo={(editor) =>
                win.mode === 'thread' && (
                  <InlineChatQueuedEdit
                    key={editor.draftScopeKey}
                    target={target}
                    agent={agent}
                    controller={controller}
                    win={win}
                    editor={editor}
                    acceptsImages={controller.acceptsImages !== false}
                  />
                )
              }
            />
            <NativeChatInstallSlot install={install} agentLabel={agentLabel} />
            {!prompt && !failure?.final && (
              <InlineChatComposer
                editorRef={editor}
                win={win}
                agent={agent}
                target={target}
                controller={controller}
                blocked={blocked ?? install.sendBlockedReason}
              />
            )}
          </>
        )}
      </NativeChatDock>
    </NativeChatSubagentSheetLayer>
  )
}

function ConversationContent(props: InlineChatConversationProps): React.JSX.Element {
  const { win, thread, agent, target, path } = props
  const root = useRef<HTMLDivElement>(null)
  const appearance = useNativeChatStoreAppearanceStyle()
  const fileLinkContext = useMemo(
    () => ({
      worktreeId: win.worktreeId,
      worktreePath: path,
      runtimeEnvironmentId: target.kind === 'environment' ? target.environmentId : null
    }),
    [win.worktreeId, path, target]
  )
  const links = useNativeChatLinkActions(fileLinkContext, root, {
    sessionId: thread?.sessionId ?? null,
    isVisible: true
  })
  const outage = useNativeChatHostOutage(target)
  const notice = useNativeChatHostOutageNotice(outage)
  const gate = useNativeChatHostSendGate(target, agent, outage)
  const blocked = gate.sendBlockedReason ?? notice?.text ?? null
  return (
    <div
      ref={root}
      data-native-chat-root="true"
      data-native-chat-scheme={appearance.colorScheme}
      tabIndex={-1}
      style={appearance}
      className={`${NATIVE_CHAT_APPEARANCE_ROOT_CLASS} relative flex min-h-0 w-full flex-1 flex-col [container-type:size] focus:outline-none`}
    >
      <NativeChatLinkProviders links={links}>
        {notice && <NativeChatPromptSlotNotices notices={[notice]} />}
        {thread ? (
          <ThreadPane {...props} thread={thread} blocked={blocked} reachable={!outage} />
        ) : (
          <DraftPane {...props} blocked={blocked} />
        )}
      </NativeChatLinkProviders>
      <LinkActionPopover request={links.linkActionRequest} onClose={links.closeLinkActions} />
    </div>
  )
}

export function InlineChatConversationPane(props: InlineChatConversationProps): React.JSX.Element {
  const { win, agent } = props
  const owner = useRef(win)
  const handBack = useMemo(
    () => (text: string, images: readonly { path: string }[]) => {
      const previous = useAppStore.getState()
      const paths = images.map(({ path }) => path)
      const next = changeInlineChatComposer(previous, owner.current, (current) =>
        recoverInlineChatEdit(current, agent, text, paths)
      )
      useAppStore.setState(next)
      return next !== previous
    },
    [agent]
  )
  return (
    <NativeChatViewTabContext value={null}>
      <NativeChatQueuedEditHandBackContext value={handBack}>
        <ConversationContent {...props} />
      </NativeChatQueuedEditHandBackContext>
    </NativeChatViewTabContext>
  )
}
