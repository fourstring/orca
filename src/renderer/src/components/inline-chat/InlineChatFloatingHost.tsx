import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  chatAsksNoApprovals,
  isNativeChatAgent,
  type NativeChatAgent
} from '../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import type {
  ResolvedInlineAnchor,
  ResolvedInlineChatThread
} from '../../../../shared/inline-chat/inline-chat-types'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { useTranslate } from '@/i18n/use-translate'
import { requireInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import { useAppStore } from '@/store'
import { buildInlineChatFileResolutionKey } from '@/store/slices/inline-chat/inline-chat-store-keys'
import type { InlineChatFloatingWindowState } from '@/store/slices/inline-chat/inline-chat-store-types'
import { InlineChatFloatingWindow } from './InlineChatFloatingWindow'
import { InlineChatWindowHeader } from './InlineChatWindowHeader'
import {
  inlineChatBoundaryKey,
  useInlineChatFloatingOwner,
  inlineChatOperationId,
  isInlineChatCurrent
} from './inline-chat-floating-owner'
import { formatInlineChatLineRange } from './inline-chat-thread-tree'
import { canSubmitInlineChatDraft, isCurrentInlineChatDraft } from './inline-chat-submit-selection'
import { extractInlineChatActionError } from './inline-chat-window-header-errors'
import { useInlineChatFloatingProjection } from './use-inline-chat-floating-projection'

const Conversation = lazy(async () => ({
  default: (await import('./InlineChatConversationPane')).InlineChatConversationPane
}))

function useFloatingResolution(win: InlineChatFloatingWindowState) {
  const { hostId, worktree, filePath, viewTarget, resolutionKey } = win
  const resolve = useAppStore((state) => state.resolveInlineChatFile)
  const subscribe = useAppStore((state) => state.ensureInlineChatRepoSubscribed)
  const base = useMemo(
    () => ({ hostId, worktree, filePath, viewTarget }),
    [hostId, worktree, filePath, viewTarget]
  )
  const defaultKey = buildInlineChatFileResolutionKey(base)
  const savedRequest = useAppStore((state) =>
    resolutionKey ? state.inlineChatFileResolutions[resolutionKey]?.request : undefined
  )
  const saved =
    savedRequest && buildInlineChatFileResolutionKey({ ...savedRequest, ...base }) === resolutionKey
      ? savedRequest
      : null
  const oldPath = saved?.workingTreeOldPath
  const includeOther =
    saved?.includeNonAncestorUnanchored ??
    resolutionKey ===
      buildInlineChatFileResolutionKey({ ...base, includeNonAncestorUnanchored: true })
  const key = saved || includeOther ? (resolutionKey ?? defaultKey) : defaultKey
  const entry = useAppStore((state) => state.inlineChatFileResolutions[key])
  const identity = entry?.result?.repoIdentity
  const repo = identity?.kind !== 'unavailable' ? identity?.repoCommonDirKey : undefined
  useEffect(() => {
    const request = {
      ...base,
      workingTreeOldPath: oldPath,
      includeNonAncestorUnanchored: includeOther
    }
    void resolve(request)
  }, [base, key, includeOther, oldPath, resolve])
  useEffect(() => (repo ? subscribe(hostId, repo) : undefined), [hostId, repo, subscribe])
  return entry
}

function intersects(anchor: ResolvedInlineAnchor, start: number, end: number): boolean {
  const position = anchor.resolution
  return (
    position.kind === 'anchored' &&
    position.currentStartLine <= end &&
    position.currentEndLine >= start
  )
}

function FloatingChat({
  win,
  path,
  portal,
  editorTabId,
  pairingRevision
}: NonNullable<ReturnType<typeof useInlineChatFloatingOwner>>): React.JSX.Element {
  const copy = getInlineChatCopy(useTranslate())
  const entry = useFloatingResolution(win)
  const { projection, dirty, surfaceKind, needsSelection } = useInlineChatFloatingProjection(
    win,
    entry,
    editorTabId,
    pairingRevision
  )
  const geometry = useAppStore((state) => state.inlineChatFloatingGeometry)
  const setGeometry = useAppStore((state) => state.setInlineChatFloatingGeometry)
  const preferred = useAppStore((state) => state.settings?.defaultTuiAgent)
  const target = useMemo(() => requireInlineChatRpcTarget(win.hostId), [win.hostId])
  const [error, setError] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState<number | null>(null)
  const [dismissedDraft, setDismissedDraft] = useState<string>()
  const [pending, setPending] = useState<string | null>(null)
  const forkIntent = useRef<{ throughItemId?: string; operation: string; busy: boolean } | null>(
    null
  )
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const current = () => mounted.current && isInlineChatCurrent(win)
  const historyOnly = win.mode === 'thread' && win.historyOnly === true
  const canWrite = () => !historyOnly && current()
  const anchors = useMemo(
    () => [...(projection?.anchored ?? []), ...(projection?.unanchored ?? [])],
    [projection]
  )
  const anchorId = win.mode === 'thread' ? win.anchorId : win.existingAnchorId
  const snapshot = win.mode === 'thread' ? win.anchorSnapshot : null
  const projected = anchors.find((candidate) => candidate.anchorId === anchorId)
  const pendingProjection = dirty && !projected
  const anchor = useMemo(
    () =>
      projected && snapshot && projected.threads !== snapshot.threads
        ? { ...projected, threads: snapshot.threads }
        : (projected ?? snapshot),
    [projected, snapshot]
  )
  const thread =
    win.mode === 'thread'
      ? (anchor?.threads.find(
          (candidate) =>
            candidate.threadId === win.threadId && candidate.sessionId === win.sessionId
        ) ?? null)
      : null
  const position = pendingProjection ? null : anchor?.resolution
  const range =
    win.mode === 'draft' && !win.existingAnchorId
      ? needsSelection
        ? null
        : win.range
      : position?.kind === 'anchored'
        ? { startLine: position.currentStartLine, endLine: position.currentEndLine }
        : null
  const start = range?.startLine
  const end = range?.endLine
  const tree = useMemo(() => {
    const overlapping =
      start && end
        ? anchors.filter((item) => item.anchorId !== anchorId && intersects(item, start, end))
        : []
    return anchor ? [anchor, ...overlapping] : overlapping
  }, [anchor, anchorId, anchors, start, end])
  const agentId =
    win.mode === 'draft'
      ? (win.composer?.agent ?? (preferred && isNativeChatAgent(preferred) ? preferred : 'claude'))
      : thread?.agentId
  const agent = agentId && isNativeChatAgent(agentId) ? agentId : null
  const close = () => {
    if (current()) {
      useAppStore.getState().closeInlineChatFloatingWindow()
    }
  }
  const select = (selected: ResolvedInlineAnchor, next: ResolvedInlineChatThread) => {
    if (!current()) {
      return
    }
    const choice = {
      anchorId: selected.anchorId,
      anchorSnapshot: selected,
      threadId: next.threadId,
      sessionId: next.sessionId
    }
    const state = useAppStore.getState()
    if (win.mode === 'thread') {
      state.selectInlineChatThread(choice)
    } else {
      state.openInlineChatFloatingWindow({ ...win, ...choice, surfaceKind })
    }
  }
  const newThread = () => {
    if (
      !canWrite() ||
      (win.mode === 'draft' && (!isCurrentInlineChatDraft(win) || !canSubmitInlineChatDraft(win)))
    ) {
      return
    }
    const draftId = createNonSecureContextUuid()
    const state = useAppStore.getState()
    if (win.mode === 'thread' && win.parkedDraft) {
      state.openInlineChatDraft({ ...win.parkedDraft, fileId: win.fileId })
    } else if (win.mode === 'draft') {
      state.openInlineChatDraft({ ...win, draftId, composer: undefined })
    } else if (anchor && !pendingProjection) {
      state.openInlineChatDraft({
        ...win,
        surfaceKind,
        draftId,
        composer: undefined,
        existingAnchorId: anchor.anchorId,
        range:
          anchor.resolution.kind === 'anchored'
            ? {
                startLine: anchor.resolution.currentStartLine,
                endLine: anchor.resolution.currentEndLine,
                startCol: anchor.resolution.currentStartCol,
                endCol: anchor.resolution.currentEndCol
              }
            : anchor.originalRange,
        selectedRawText: anchor.selectedRawText,
        selectedVisibleText: anchor.selectedVisibleText,
        visibleTextOccurrence: anchor.visibleTextOccurrence,
        mdBlockStartLine: anchor.mdBlockStartLine,
        mdBlockEndLine: anchor.mdBlockEndLine,
        isDiffOriginalSide: surfaceKind === 'monaco-diff-original'
      })
    }
  }
  const fork = async (throughItemId?: string) => {
    if (
      !thread ||
      !canWrite() ||
      forkIntent.current?.busy ||
      (!thread.isForeignWorktree && !throughItemId)
    ) {
      return
    }
    const previous = forkIntent.current
    const operation =
      previous && previous.throughItemId === throughItemId
        ? previous.operation
        : inlineChatOperationId()
    forkIntent.current = { throughItemId, operation, busy: true }
    setPending(throughItemId ?? thread.threadId)
    setError(null)
    const params = {
      worktree: win.worktree,
      sourceThreadId: thread.threadId,
      clientOperationId: operation
    }
    const options = { hostId: win.hostId, selectForkIf: canWrite }
    try {
      const state = useAppStore.getState()
      if (thread.isForeignWorktree) {
        await state.branchInlineChatInWorkspace(
          { ...params, throughItemId, ...branchAgent(agent) },
          options
        )
      } else if (throughItemId) {
        await state.forkInlineChat({ ...params, throughItemId }, options)
      }
    } catch (cause) {
      if (current()) {
        setError(extractInlineChatActionError(cause) ?? copy.sendFailed)
      }
    } finally {
      forkIntent.current.busy = false
      if (mounted.current) {
        setPending(null)
      }
    }
  }
  const parkedDraft = win.mode === 'thread' && !historyOnly ? win.parkedDraft : undefined
  const parkedError =
    parkedDraft?.composer?.attempt?.error && dismissedDraft !== parkedDraft.draftId
  const failure = entry?.status === 'error' && entry.generation !== dismissed ? entry.error : null
  const boundary = inlineChatBoundaryKey(win)
  return (
    <InlineChatFloatingWindow
      open
      className="[container-type:size]"
      geometry={geometry}
      anchorRect={win.anchorRect}
      portalContainer={portal}
      sessionBoundaryKey={boundary}
      onGeometryChange={setGeometry}
      onClose={close}
      header={
        <InlineChatWindowHeader
          className="scrollbar-sleek max-h-[40cqh] overflow-y-auto"
          mode={win.mode}
          anchors={tree}
          activeAnchor={anchor}
          activeThread={thread}
          draftRangeLabel={range && formatInlineChatLineRange(range.startLine, range.endLine)}
          draftSupportsPermissionMode={!agent || !chatAsksNoApprovals(agent)}
          errorMessage={error ?? failure ?? (parkedError ? copy.resumeDraft : null)}
          onDismissError={() => {
            if (error) {
              setError(null)
            } else if (failure) {
              setDismissed(entry?.generation ?? null)
            } else {
              setDismissedDraft(parkedDraft?.draftId)
            }
          }}
          onSelectThread={(selectedId, threadId, sessionId) => {
            const selected = tree.find((item) => item.anchorId === selectedId)
            const next = selected?.threads.find(
              (item) => item.threadId === threadId && item.sessionId === sessionId
            )
            if (selected && next) {
              select(selected, next)
            }
          }}
          onNewThread={
            historyOnly ||
            needsSelection ||
            (pendingProjection && win.mode === 'thread' && !parkedDraft)
              ? undefined
              : newThread
          }
          onRenameThread={
            historyOnly
              ? undefined
              : async (threadId, title) => {
                  if (canWrite()) {
                    await useAppStore
                      .getState()
                      .renameInlineChatThread({ threadId, title }, { hostId: win.hostId })
                  }
                }
          }
          onDeleteThread={
            historyOnly
              ? undefined
              : (threadId) =>
                  canWrite()
                    ? useAppStore
                        .getState()
                        .deleteInlineChatThread({ threadId }, { hostId: win.hostId })
                    : undefined
          }
          onBranchInWorkspace={!historyOnly && thread?.isForeignWorktree ? () => fork() : undefined}
          onClose={close}
        />
      }
    >
      <Suspense fallback={null}>
        {agent && (win.mode === 'draft' || thread) ? (
          <Conversation
            win={win}
            needsSelection={needsSelection}
            agent={agent}
            thread={thread}
            target={target}
            path={path}
            pendingFork={pending}
            onFork={fork}
            onSource={(sessionId) => {
              const source = anchor?.threads.find((candidate) => candidate.sessionId === sessionId)
              if (anchor && source) {
                select(anchor, source)
              }
            }}
          />
        ) : (
          <p role="alert" className="p-3 text-xs text-muted-foreground">
            {thread ? copy.agentUnavailable : copy.historyUnavailable}
          </p>
        )}
      </Suspense>
    </InlineChatFloatingWindow>
  )
}

function branchAgent(agent: NativeChatAgent | null) {
  return agent && !chatAsksNoApprovals(agent)
    ? { agent, permissionMode: 'ask' as const }
    : { agent: agent ?? undefined }
}

export function InlineChatFloatingHost(): React.JSX.Element | null {
  const owner = useInlineChatFloatingOwner()
  return owner ? <FloatingChat key={owner.generation} {...owner} /> : null
}
