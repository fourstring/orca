import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  InlineChatDeleteResult,
  ResolvedInlineChatThread
} from '../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatCopy } from '@/i18n/inline-chat-copy'
import {
  collectInlineChatTreeThreadIds,
  type InlineChatThreadTreeModel
} from './inline-chat-thread-tree'
import {
  extractInlineChatActionError,
  formatInlineChatDeleteError,
  isInlineChatDeleteRefusedResult
} from './inline-chat-floating-fork-mutation'
import type { InlineChatWindowHeaderBusyAction } from './InlineChatWindowHeaderSwitcher'

type InFlightAction = InlineChatWindowHeaderBusyAction & { token: number }

async function runHeaderTask(task: () => Promise<void>, release: () => void): Promise<void> {
  try {
    await task()
  } finally {
    release()
  }
}

export type UseInlineChatWindowHeaderActionsParams = {
  mode: 'thread' | 'draft'
  contextKey: string
  treeModel: InlineChatThreadTreeModel
  activeThread: ResolvedInlineChatThread | null
  busyAction: InlineChatWindowHeaderBusyAction | null
  copy: InlineChatCopy
  onSelectThread: (anchorId: string, threadId: string, sessionId: string) => void
  onNewThread?: () => void
  onRenameThread?: (threadId: string, title: string) => Promise<void> | void
  onDeleteThread?: (
    threadId: string
  ) => Promise<InlineChatDeleteResult | void> | InlineChatDeleteResult | void
  onBranchInWorkspace?: (threadId: string) => Promise<void> | void
}

export function useInlineChatWindowHeaderActions({
  mode,
  contextKey,
  treeModel,
  activeThread,
  busyAction,
  copy,
  onSelectThread,
  onNewThread,
  onRenameThread,
  onDeleteThread,
  onBranchInWorkspace
}: UseInlineChatWindowHeaderActionsParams) {
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [editingThreadId, setEditingThreadId] = useState<string | null>(null)
  const [renameErrorState, setRenameErrorState] = useState<{
    threadId: string
    message: string
  } | null>(null)
  const [localBusyAction, setLocalBusyAction] = useState<InlineChatWindowHeaderBusyAction | null>(
    null
  )
  const [localErrorState, setLocalErrorState] = useState<{
    contextKey: string
    message: string
  } | null>(null)

  const treeThreadIds = useMemo(() => collectInlineChatTreeThreadIds(treeModel), [treeModel])
  const effectiveEditingThreadId =
    editingThreadId !== null && treeThreadIds.has(editingThreadId) ? editingThreadId : null
  const effectiveRenameError =
    effectiveEditingThreadId !== null && renameErrorState?.threadId === effectiveEditingThreadId
      ? renameErrorState.message
      : null
  const localError = localErrorState?.contextKey === contextKey ? localErrorState.message : null
  const activeBusy = busyAction ?? localBusyAction
  const isAnyBusy = activeBusy !== null

  const isMountedRef = useRef(true)
  const inFlightActionRef = useRef<InFlightAction | null>(null)
  const nextActionTokenRef = useRef(0)
  const liveRef = useRef({
    externalBusy: busyAction !== null,
    contextKey,
    switcherOpen,
    editingThreadId: effectiveEditingThreadId,
    treeThreadIds
  })

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  useEffect(() => {
    liveRef.current = {
      externalBusy: busyAction !== null,
      contextKey,
      switcherOpen,
      editingThreadId: effectiveEditingThreadId,
      treeThreadIds
    }
  }, [busyAction, contextKey, effectiveEditingThreadId, switcherOpen, treeThreadIds])

  const runGuardedAction = useCallback(
    (
      kind: InlineChatWindowHeaderBusyAction['kind'],
      threadId: string,
      task: (capturedContextKey: string) => Promise<void>
    ) => {
      if (inFlightActionRef.current !== null || liveRef.current.externalBusy) {
        return
      }
      const token = nextActionTokenRef.current + 1
      nextActionTokenRef.current = token
      inFlightActionRef.current = { token, kind, threadId }
      const capturedContextKey = liveRef.current.contextKey
      setLocalBusyAction({ kind, threadId })
      void runHeaderTask(
        () => task(capturedContextKey),
        () => {
          if (inFlightActionRef.current?.token === token) {
            inFlightActionRef.current = null
            if (isMountedRef.current) {
              setLocalBusyAction(null)
            }
          }
        }
      )
    },
    []
  )

  const closeSwitcherAndResetRename = useCallback(() => {
    liveRef.current.switcherOpen = false
    liveRef.current.editingThreadId = null
    setSwitcherOpen(false)
    setEditingThreadId(null)
    setRenameErrorState(null)
  }, [])

  const handleSwitcherOpenChange = useCallback(
    (open: boolean) => {
      if (!open) {
        closeSwitcherAndResetRename()
        return
      }
      liveRef.current.switcherOpen = true
      setSwitcherOpen(true)
    },
    [closeSwitcherAndResetRename]
  )

  const handleCancelRename = useCallback(() => {
    liveRef.current.editingThreadId = null
    setEditingThreadId(null)
    setRenameErrorState(null)
  }, [])

  const handleClearRenameError = useCallback(() => {
    setRenameErrorState(null)
  }, [])

  const handlePopoverEscapeKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (effectiveEditingThreadId === null) {
        return
      }
      event.preventDefault()
      const isCurrentlyRenaming =
        activeBusy?.kind === 'rename' && activeBusy.threadId === effectiveEditingThreadId
      if (!isCurrentlyRenaming) {
        handleCancelRename()
      }
    },
    [activeBusy, effectiveEditingThreadId, handleCancelRename]
  )

  const handleSelectThread = useCallback(
    (anchorId: string, threadId: string, sessionId: string) => {
      closeSwitcherAndResetRename()
      setLocalErrorState(null)
      onSelectThread(anchorId, threadId, sessionId)
    },
    [closeSwitcherAndResetRename, onSelectThread]
  )

  const handleStartRename = useCallback((threadId: string) => {
    liveRef.current.editingThreadId = threadId
    setEditingThreadId(threadId)
    setRenameErrorState(null)
  }, [])

  const handleSubmitRename = useCallback(
    (threadId: string, title: string) => {
      if (!onRenameThread) {
        return
      }
      runGuardedAction('rename', threadId, async (capturedContextKey) => {
        setRenameErrorState(null)
        try {
          await onRenameThread(threadId, title)
          if (!isMountedRef.current) {
            return
          }
          if (liveRef.current.editingThreadId === threadId) {
            liveRef.current.editingThreadId = null
            setEditingThreadId((current) => (current === threadId ? null : current))
          }
          setRenameErrorState((current) => (current?.threadId === threadId ? null : current))
        } catch (error) {
          if (!isMountedRef.current) {
            return
          }
          const message = extractInlineChatActionError(error) ?? copy.renameThread
          if (
            liveRef.current.switcherOpen &&
            liveRef.current.editingThreadId === threadId &&
            liveRef.current.treeThreadIds.has(threadId)
          ) {
            setRenameErrorState({ threadId, message })
          } else if (liveRef.current.contextKey === capturedContextKey) {
            setLocalErrorState({ contextKey: capturedContextKey, message })
          }
        }
      })
    },
    [copy.renameThread, onRenameThread, runGuardedAction]
  )

  const handleDeleteThread = useCallback(
    (threadId: string) => {
      if (!onDeleteThread) {
        return
      }
      runGuardedAction('delete', threadId, async (capturedContextKey) => {
        setLocalErrorState(null)
        try {
          const result = await onDeleteThread(threadId)
          if (
            isMountedRef.current &&
            isInlineChatDeleteRefusedResult(result) &&
            liveRef.current.contextKey === capturedContextKey
          ) {
            setLocalErrorState({ contextKey: capturedContextKey, message: copy.deleteRefused })
            closeSwitcherAndResetRename()
          }
        } catch (error) {
          if (isMountedRef.current && liveRef.current.contextKey === capturedContextKey) {
            setLocalErrorState({
              contextKey: capturedContextKey,
              message: formatInlineChatDeleteError(error, copy)
            })
            closeSwitcherAndResetRename()
          }
        }
      })
    },
    [closeSwitcherAndResetRename, copy, onDeleteThread, runGuardedAction]
  )

  const handleBranchInWorkspace = useCallback(() => {
    if (!onBranchInWorkspace || mode !== 'thread' || !activeThread) {
      return
    }
    const { threadId } = activeThread
    runGuardedAction('branch', threadId, async (capturedContextKey) => {
      setLocalErrorState(null)
      try {
        await onBranchInWorkspace(threadId)
      } catch (error) {
        if (isMountedRef.current && liveRef.current.contextKey === capturedContextKey) {
          setLocalErrorState({
            contextKey: capturedContextKey,
            message: extractInlineChatActionError(error) ?? copy.branchInWorkspaceAction
          })
        }
      }
    })
  }, [activeThread, copy.branchInWorkspaceAction, mode, onBranchInWorkspace, runGuardedAction])

  const handleNewThreadClick = useCallback(() => {
    closeSwitcherAndResetRename()
    setLocalErrorState(null)
    onNewThread?.()
  }, [closeSwitcherAndResetRename, onNewThread])

  const clearLocalError = useCallback(() => {
    setLocalErrorState(null)
  }, [])

  return {
    switcherOpen,
    effectiveEditingThreadId,
    effectiveRenameError,
    activeBusy,
    isAnyBusy,
    localError,
    handleSwitcherOpenChange,
    handlePopoverEscapeKeyDown,
    handleSelectThread,
    handleStartRename,
    handleSubmitRename,
    handleCancelRename,
    handleClearRenameError,
    handleDeleteThread,
    handleBranchInWorkspace,
    handleNewThreadClick,
    clearLocalError
  }
}
