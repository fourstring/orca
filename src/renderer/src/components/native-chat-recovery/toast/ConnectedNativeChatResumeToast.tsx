import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { activateAiVaultStructuredSession } from '@/lib/agent-session/open/activate-ai-vault-structured-session'
import { getStructuredAgentSessionStatusFeed } from '@/runtime/native-chat/status/structured-agent-session-status-feed'
import { structuredChatShownName } from '@/runtime/native-chat/naming/structured-chat-shown-name'
import { getRuntimeTargetHostId } from '@/runtime/rpc/targets/runtime-client-target'
import { useBotsEnabled, useHostBots } from '@/lib/bot-catalog'
import type { Bot } from '../../../../../shared/bot-types'
import { workspaceMayHaveAgent } from '../../../../../shared/bots/workspace-agent-resolution'
import type { ResumeCandidate } from '../tree/native-chat-resume-on-restart-grouping'
import { NATIVE_CHAT_RESUME_SETTING_SECTION_ID } from '../../settings/chat/native-chat-resume-setting-target'
import {
  useNativeChatRestartOffer,
  useNativeChatRestartRun
} from '../offers/native-chat-resume-on-restart-store'
import type { NativeChatRestartStore } from '../offers/native-chat-restart-runtime-store'
import type { ResumeFailureAction } from '../failures/native-chat-resume-failure-guidance'
import type { ResumeRun } from '../runs/native-chat-resume-run'
import { resumeRunFailures } from '../runs/native-chat-resume-run-view'
import {
  resumeRowBot,
  resumeToastShowsDetails,
  resumeToastView
} from './native-chat-resume-toast-view'
import { NativeChatResumeToast } from './NativeChatResumeToast'
import { useResumeToastAutoDismiss } from './use-resume-toast-auto-dismiss'
import { appStoreActions } from '@/store/actions'

/** Closing is a snooze: the host keeps the offer and the status bar keeps the way back to it. */
function snoozeResumeToast(store: NativeChatRestartStore): void {
  store.consumeNativeChatResumeOnRestartDialogRequest()
  store.releaseFinishedNativeChatRestartRun()
}

/** The toaster measures a toast only when it is issued; re-issuing in place keeps its state. */
function reissueResumeToast(store: NativeChatRestartStore, toastId: string): void {
  // Issuing a closed id would bring it back; a report that already left stays gone.
  if (!toast.getToasts().some((entry) => entry.id === toastId)) {
    return
  }
  toast.custom(() => <ConnectedNativeChatResumeToast store={store} toastId={toastId} />, {
    id: toastId
  })
}

function withoutInlineChatRun(
  run: ResumeRun | null,
  inlineChatIds: ReadonlySet<string>
): ResumeRun | null {
  if (!run || inlineChatIds.size === 0) {
    return run
  }
  const entries = run.entries.filter((entry) => !inlineChatIds.has(entry.candidate.sessionId))
  const resumedBefore = run.resumedBefore?.filter((entry) => !inlineChatIds.has(entry.sessionId))
  if (entries.length === 0 && (resumedBefore?.length ?? 0) === 0) {
    return null
  }
  return {
    ...run,
    entries,
    ...(resumedBefore ? { resumedBefore } : {}),
    ...(run.continued
      ? { continued: run.continued.filter((entry) => !inlineChatIds.has(entry.sessionId)) }
      : {})
  }
}

export function ConnectedNativeChatResumeToast({
  store,
  toastId
}: {
  store: NativeChatRestartStore
  toastId: string
}): React.JSX.Element {
  const { candidates, failed, listedAt } = useNativeChatRestartOffer(true, store)
  const run = useNativeChatRestartRun(store)
  const feed = useMemo(() => getStructuredAgentSessionStatusFeed(store.target), [store.target])
  useEffect(() => feed.activate(), [feed])
  const watchedSessionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const entry of candidates) {
      ids.add(entry.sessionId)
    }
    for (const entry of failed) {
      ids.add(entry.sessionId)
    }
    for (const entry of run?.entries ?? []) {
      ids.add(entry.candidate.sessionId)
    }
    for (const entry of run?.resumedBefore ?? []) {
      ids.add(entry.sessionId)
    }
    return [...ids]
  }, [candidates, failed, run])
  const subscribeInlineChatStatus = useCallback(
    (listener: () => void) => {
      const unsubscribes = watchedSessionIds.map((sessionId) =>
        feed.subscribeSession(sessionId, listener)
      )
      return () => unsubscribes.forEach((unsubscribe) => unsubscribe())
    },
    [feed, watchedSessionIds]
  )
  const inlineChatIdsKey = useSyncExternalStore(
    subscribeInlineChatStatus,
    () =>
      watchedSessionIds
        .filter((sessionId) => feed.getSnapshot().get(sessionId)?.purpose === 'inline-chat')
        .join('\n'),
    () => ''
  )
  const inlineChatIds = useMemo(
    () => new Set(inlineChatIdsKey ? inlineChatIdsKey.split('\n') : []),
    [inlineChatIdsKey]
  )
  const visibleCandidates = useMemo(
    () =>
      inlineChatIds.size === 0
        ? candidates
        : candidates.filter((entry) => !inlineChatIds.has(entry.sessionId)),
    [candidates, inlineChatIds]
  )
  const visibleFailed = useMemo(
    () =>
      inlineChatIds.size === 0
        ? failed
        : failed.filter((entry) => !inlineChatIds.has(entry.sessionId)),
    [failed, inlineChatIds]
  )
  const visibleRun = useMemo(() => withoutInlineChatRun(run, inlineChatIds), [run, inlineChatIds])
  const failureBySession = useMemo(
    () => resumeRunFailures(visibleRun, visibleFailed),
    [visibleRun, visibleFailed]
  )
  const remote = store.target.kind === 'environment'
  const view = useMemo(
    () => resumeToastView(visibleRun, visibleCandidates, failureBySession, remote),
    [visibleRun, visibleCandidates, failureBySession, remote]
  )
  const openSettingsPage = appStoreActions.openSettingsPage
  const openSettingsTarget = appStoreActions.openSettingsTarget
  // Read here, so a server renamed while its report is open updates in place.
  const environmentId = store.target.kind === 'environment' ? store.target.environmentId : null
  const machineName = useAppStoreKey('runtimeEnvironments', (runtimeEnvironments) =>
    environmentId === null
      ? undefined
      : runtimeEnvironments.find((environment) => environment.id === environmentId)?.name
  )
  const close = useCallback(() => snoozeResumeToast(store), [store])

  const finishedRun = view.phase === 'finished' ? run : null
  useEffect(() => {
    if (finishedRun) {
      store.markFinishedNativeChatRestartRunShown(finishedRun)
    }
  }, [finishedRun, store])

  // Details and row changes resize it; without a fresh measure it would grow off the screen.
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const node = root.current
    if (!node) {
      return
    }
    let height = node.getBoundingClientRect().height
    const observer = new ResizeObserver(() => {
      const next = node.getBoundingClientRect().height
      if (Math.abs(next - height) > 0.5) {
        height = next
        reissueResumeToast(store, toastId)
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [store, toastId])
  const { onDetailsOpened } = useResumeToastAutoDismiss(
    view.phase === 'finished' && view.counts.needsYou === 0,
    close,
    root,
    resumeToastShowsDetails(view)
  )

  const nameFor = useCallback(
    (sessionId: string, fallback: string) =>
      inlineChatIds.has(sessionId)
        ? fallback
        : structuredChatShownName(feed, sessionId)?.trim() || fallback,
    [feed, inlineChatIds]
  )
  // Read host bots only after Details opens and a chat row can belong to a bot.
  const [detailsOpened, setDetailsOpened] = useState(false)
  const botsEnabled = useBotsEnabled()
  const hostId = getRuntimeTargetHostId(store.target)
  const mayHaveBot =
    detailsOpened &&
    view.rows.some(
      (row) =>
        row.candidate.surface !== 'terminal' && workspaceMayHaveAgent(row.candidate.workspaceId)
    )
  const hostBots = useHostBots(hostId, botsEnabled && mayHaveBot)
  const botFor = (candidate: ResumeCandidate): Bot | null =>
    resumeRowBot(hostBots, candidate, hostId)

  const onResume = useCallback(
    (ids: readonly string[]) => {
      const allowed = ids.filter((id) => !inlineChatIds.has(id))
      if (allowed.length > 0) {
        void store.continueNativeChatRestartOffer(allowed)
      }
    },
    [inlineChatIds, store]
  )

  const onRowAction = useCallback(
    (action: ResumeFailureAction, sessionId: string): void => {
      if (inlineChatIds.has(sessionId)) {
        return
      }
      if (action === 'dismiss') {
        void store.dismissNativeChatRestartOffer([sessionId])
        return
      }
      if (action === 'retry') {
        void store.continueNativeChatRestartOffer([sessionId])
        return
      }
      const row = view.rows.find((entry) => entry.candidate.sessionId === sessionId)
      if (!row) {
        return
      }
      // Opening is read-only; the person's own send settles the record.
      close()
      const session = {
        agent: row.candidate.agent,
        structuredSession: { workspaceId: row.candidate.workspaceId, sessionId }
      }
      void (remote
        ? activateAiVaultStructuredSession(session, undefined, store.target)
        : activateAiVaultStructuredSession(session))
    },
    [close, inlineChatIds, remote, store, view.rows]
  )

  const onDismissAll = useCallback(() => {
    close()
    void store.dismissNativeChatRestartOffer()
  }, [close, store])

  const onOpenSettings = useCallback(() => {
    close()
    openSettingsPage()
    openSettingsTarget({
      pane: 'chat',
      repoId: null,
      sectionId: NATIVE_CHAT_RESUME_SETTING_SECTION_ID
    })
  }, [close, openSettingsPage, openSettingsTarget])

  // The wrapper always renders, so its size is observed from the first paint.
  return (
    <div
      ref={root}
      // Unstyled toasts aren't given the toaster's width; fill it rather than shrink to the text.
      // At sonner's own max-width:600px breakpoint every toast row is sized to the window instead, so
      // fill that row to keep both edges in line with the standard toasts stacked beside it.
      className="w-[var(--width,100%)] max-w-full [@media(max-width:600px)]:w-full"
    >
      {view.rows.length > 0 && (
        <NativeChatResumeToast
          view={view}
          machineName={remote ? machineName : undefined}
          listedAt={listedAt}
          nameFor={nameFor}
          botFor={botFor}
          onResume={onResume}
          onRowAction={onRowAction}
          onDetailsOpened={() => {
            setDetailsOpened(true)
            onDetailsOpened()
          }}
          onDismissAll={remote ? undefined : onDismissAll}
          onOpenSettings={onOpenSettings}
          onClose={close}
        />
      )}
    </div>
  )
}
