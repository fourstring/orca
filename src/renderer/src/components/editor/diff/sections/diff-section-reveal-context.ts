import { createContext, useEffectEvent, useLayoutEffect, type ContextType } from 'react'
import type {
  InlineChatRevealAnchorHandler,
  InlineChatRevealAnchorOutcome,
  InlineChatRevealAnchorRequest
} from '@/components/inline-chat/reveal-contract'

export const CombinedDiffRevealContext = createContext<{
  navigate: InlineChatRevealAnchorHandler
  pending: InlineChatRevealAnchorRequest | null
  finish: (request: InlineChatRevealAnchorRequest, outcome: InlineChatRevealAnchorOutcome) => void
} | null>(null)

export function usePendingSectionReveal(
  navigation: ContextType<typeof CombinedDiffRevealContext>,
  sectionKey: string,
  editor: { getModel(): unknown } | null,
  effective: boolean | null,
  generation: symbol | undefined,
  stale: boolean | undefined,
  run: (
    request: InlineChatRevealAnchorRequest,
    signal: AbortSignal
  ) => InlineChatRevealAnchorOutcome | Promise<InlineChatRevealAnchorOutcome>
) {
  const pendingReveal = useEffectEvent(run)
  useLayoutEffect(() => {
    const request = navigation?.pending
    if (
      !navigation ||
      !request ||
      request.sectionKey !== sectionKey ||
      !editor ||
      effective === null
    ) {
      return
    }
    const cancel = new AbortController()
    let frame = 0
    const start = () => {
      if (!editor.getModel()) {
        frame = window.requestAnimationFrame(start)
        return
      }
      void Promise.resolve(pendingReveal(request, cancel.signal)).then((outcome) => {
        if (!cancel.signal.aborted) {
          navigation.finish(request, outcome)
        }
      })
    }
    start()
    return () => {
      cancel.abort()
      window.cancelAnimationFrame(frame)
    }
  }, [navigation, sectionKey, editor, effective, generation, stale])
}
