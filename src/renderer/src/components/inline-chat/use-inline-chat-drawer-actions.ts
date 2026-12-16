import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { InlineChatDeleteResult } from '../../../../shared/inline-chat/inline-chat-types'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store/index'
import { resolveInlineChatContentProof } from '../editor/agent-selection/inline-chat-selection-verification'
import type { InlineChatAnchorRect } from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  buildDrawerOpenAnchorDispatch,
  buildVerifiedDrawerReanchorPayload,
  dispatchInlineChatDrawerReveal,
  formatInlineChatDrawerDeleteError,
  formatInlineChatDrawerDeleteRefusal,
  isInlineChatDrawerDeleteRefusalError,
  isInlineChatDrawerMutationBlocked
} from './inline-chat-drawer-reanchor-guard'
import type {
  InlineChatDrawerActionsParams,
  InlineChatDrawerActionsResult,
  InlineChatDrawerAnchorItem,
  InlineChatDrawerBusyAction,
  InlineChatDrawerReanchorOutcome
} from './inline-chat-drawer-types'
import {
  captureDrawerLiveSelection,
  extractInlineChatActionError,
  isInlineChatDeleteRefusedResult,
  runDrawerMutationWithFinally
} from './inline-chat-floating-fork-mutation'

export function useInlineChatDrawerActions(
  params: InlineChatDrawerActionsParams
): InlineChatDrawerActionsResult {
  const { ownerEpoch, targetGenerationKey, enabled } = params
  const t = useTranslate()
  const copy = useMemo(() => getInlineChatCopy(t), [t])
  const openInlineChatFloatingWindow = useAppStore((s) => s.openInlineChatFloatingWindow)
  const reanchorInlineChat = useAppStore((s) => s.reanchorInlineChat)
  const deleteInlineChatAnchor = useAppStore((s) => s.deleteInlineChatAnchor)

  const [busyActionState, setBusyActionState] = useState<
    | (InlineChatDrawerBusyAction & { readonly ownerEpoch: number; readonly generationKey: string })
    | null
  >(null)
  const [actionErrorState, setActionErrorState] = useState<{
    readonly ownerEpoch: number
    readonly generationKey: string
    readonly message: string
  } | null>(null)

  const isMountedRef = useRef(true)
  const inFlightActionRef = useRef<
    (InlineChatDrawerBusyAction & { readonly token: number; readonly ownerEpoch: number }) | null
  >(null)
  const nextActionTokenRef = useRef(0)
  const paramsRef = useRef(params)
  useLayoutEffect(() => {
    paramsRef.current = params
  })
  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  const canApplySettledResult = useCallback((epoch: number, key: string) => {
    const live = paramsRef.current
    return (
      isMountedRef.current &&
      live.enabled &&
      live.ownerEpoch === epoch &&
      live.targetGenerationKey === key
    )
  }, [])

  const isCurrentActiveGeneration = useCallback(
    (epoch: number, key: string) => {
      const live = paramsRef.current
      return live.open && !live.isReconcilingBaseline && canApplySettledResult(epoch, key)
    },
    [canApplySettledResult]
  )

  const beginBusyAction = useCallback(
    (kind: InlineChatDrawerBusyAction['kind'], anchorId: string) => {
      const token = ++nextActionTokenRef.current
      const capturedOwnerEpoch = ownerEpoch
      const capturedGenerationKey = targetGenerationKey
      inFlightActionRef.current = { token, ownerEpoch: capturedOwnerEpoch, kind, anchorId }
      setBusyActionState({
        ownerEpoch: capturedOwnerEpoch,
        generationKey: capturedGenerationKey,
        kind,
        anchorId
      })
      setActionErrorState(null)
      return { token, capturedOwnerEpoch, capturedGenerationKey }
    },
    [ownerEpoch, targetGenerationKey]
  )

  const finishBusyAction = useCallback(
    (token: number, capturedOwnerEpoch: number, capturedGenerationKey: string) => {
      if (inFlightActionRef.current?.token !== token) {
        return
      }
      inFlightActionRef.current = null
      if (isMountedRef.current) {
        setBusyActionState((prev) =>
          prev?.ownerEpoch === capturedOwnerEpoch && prev.generationKey === capturedGenerationKey
            ? null
            : prev
        )
      }
    },
    []
  )

  const clearActionError = useCallback(() => {
    setActionErrorState(null)
  }, [])

  const handleOpenAnchor = useCallback(
    (item: InlineChatDrawerAnchorItem, anchorRect: InlineChatAnchorRect | null) => {
      if (!isCurrentActiveGeneration(ownerEpoch, targetGenerationKey)) {
        return
      }
      const p = paramsRef.current
      if (p.primaryAwaitingInitialBody) {
        return
      }
      const dispatch = buildDrawerOpenAnchorDispatch({
        ...p,
        item,
        anchorRect,
        floatingWindow: useAppStore.getState().inlineChatFloatingWindow
      })
      if (!dispatch) {
        return
      }
      openInlineChatFloatingWindow(dispatch.openInput)
      if (dispatch.revealRequest) {
        dispatchInlineChatDrawerReveal(dispatch.revealRequest, p.onRevealAnchor)
      }
      p.onCloseDrawer()
    },
    [isCurrentActiveGeneration, openInlineChatFloatingWindow, ownerEpoch, targetGenerationKey]
  )

  const handleReanchorAnchor = useCallback(
    async (item: InlineChatDrawerAnchorItem): Promise<InlineChatDrawerReanchorOutcome> => {
      const p = paramsRef.current
      const hasInFlightForOwner = inFlightActionRef.current?.ownerEpoch === p.ownerEpoch
      if (
        !p.canReanchor ||
        isInlineChatDrawerMutationBlocked(p) ||
        !isCurrentActiveGeneration(ownerEpoch, targetGenerationKey) ||
        hasInFlightForOwner
      ) {
        return { outcome: 'forbidden' }
      }
      const captured = captureDrawerLiveSelection(p)
      const verify = () =>
        buildVerifiedDrawerReanchorPayload({
          ...paramsRef.current,
          state: useAppStore.getState(),
          anchorId: item.anchor.anchorId,
          captured
        })
      const payload = verify()
      if (!payload) {
        if (canApplySettledResult(ownerEpoch, targetGenerationKey)) {
          setActionErrorState({
            ownerEpoch,
            generationKey: targetGenerationKey,
            message: copy.reanchorNoSelectionHint
          })
        }
        return { outcome: 'no-selection' }
      }

      const { token, capturedOwnerEpoch, capturedGenerationKey } = beginBusyAction(
        'reanchor',
        item.anchor.anchorId
      )
      return runDrawerMutationWithFinally<InlineChatDrawerReanchorOutcome>({
        run: async () => {
          const proof = await resolveInlineChatContentProof(
            captured?.contentDigest,
            p.hostId,
            copy.reanchorNoSelectionHint
          )
          if (!verify() || !isCurrentActiveGeneration(ownerEpoch, targetGenerationKey)) {
            return { outcome: 'forbidden' }
          }
          const { hostId, resolutionKey } = payload
          const options = { hostId, resolutionKey, surfaceKind: captured?.eligible.surfaceKind }
          const result = await reanchorInlineChat({ ...payload.params, ...proof }, options)
          return { outcome: 'reanchored', result }
        },
        onError: (error) => {
          if (canApplySettledResult(capturedOwnerEpoch, capturedGenerationKey)) {
            setActionErrorState({
              ownerEpoch: capturedOwnerEpoch,
              generationKey: capturedGenerationKey,
              message: extractInlineChatActionError(error) ?? copy.reanchorAction
            })
          }
          return { outcome: 'forbidden' }
        },
        onFinally: () => finishBusyAction(token, capturedOwnerEpoch, capturedGenerationKey)
      })
    },
    [
      beginBusyAction,
      canApplySettledResult,
      copy.reanchorAction,
      copy.reanchorNoSelectionHint,
      finishBusyAction,
      isCurrentActiveGeneration,
      ownerEpoch,
      reanchorInlineChat,
      targetGenerationKey
    ]
  )

  const handleDeleteAnchor = useCallback(
    async (item: InlineChatDrawerAnchorItem): Promise<InlineChatDeleteResult | void> => {
      const p = paramsRef.current
      const hasInFlightForOwner = inFlightActionRef.current?.ownerEpoch === p.ownerEpoch
      if (
        !p.canDelete ||
        isInlineChatDrawerMutationBlocked(p) ||
        !isCurrentActiveGeneration(ownerEpoch, targetGenerationKey) ||
        hasInFlightForOwner
      ) {
        return undefined
      }
      const { token, capturedOwnerEpoch, capturedGenerationKey } = beginBusyAction(
        'delete',
        item.anchor.anchorId
      )
      return runDrawerMutationWithFinally<InlineChatDeleteResult | void>({
        run: async () => {
          const result = await deleteInlineChatAnchor(
            { anchorId: item.anchor.anchorId },
            { hostId: p.hostId }
          )
          if (
            isInlineChatDeleteRefusedResult(result) &&
            canApplySettledResult(capturedOwnerEpoch, capturedGenerationKey)
          ) {
            setActionErrorState({
              ownerEpoch: capturedOwnerEpoch,
              generationKey: capturedGenerationKey,
              message: formatInlineChatDrawerDeleteRefusal(t)
            })
            paramsRef.current.onRefreshAfterRefusal()
          }
          return result
        },
        onError: (error) => {
          if (canApplySettledResult(capturedOwnerEpoch, capturedGenerationKey)) {
            setActionErrorState({
              ownerEpoch: capturedOwnerEpoch,
              generationKey: capturedGenerationKey,
              message: formatInlineChatDrawerDeleteError(error, t)
            })
            if (isInlineChatDrawerDeleteRefusalError(error)) {
              paramsRef.current.onRefreshAfterRefusal()
            }
          }
          return undefined
        },
        onFinally: () => finishBusyAction(token, capturedOwnerEpoch, capturedGenerationKey)
      })
    },
    [
      beginBusyAction,
      canApplySettledResult,
      deleteInlineChatAnchor,
      finishBusyAction,
      isCurrentActiveGeneration,
      ownerEpoch,
      t,
      targetGenerationKey
    ]
  )

  return {
    busyAction:
      enabled &&
      busyActionState?.ownerEpoch === ownerEpoch &&
      busyActionState.generationKey === targetGenerationKey
        ? { kind: busyActionState.kind, anchorId: busyActionState.anchorId }
        : null,
    actionError:
      enabled &&
      actionErrorState?.ownerEpoch === ownerEpoch &&
      actionErrorState.generationKey === targetGenerationKey
        ? actionErrorState.message
        : null,
    clearActionError,
    handleOpenAnchor,
    handleReanchorAnchor,
    handleDeleteAnchor
  }
}
