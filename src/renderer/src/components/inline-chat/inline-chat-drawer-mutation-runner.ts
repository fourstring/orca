import type { InlineChatDrawerActionsParams } from './inline-chat-drawer-types'
import { captureLiveInlineChatSurfaceSelection } from './inline-chat-surface-registry'

export async function runDrawerMutationWithFinally<T>(args: {
  readonly run: () => Promise<T>
  readonly onError: (error: unknown) => T
  readonly onFinally: () => void
}): Promise<T> {
  try {
    return await args.run()
  } catch (error) {
    return args.onError(error)
  } finally {
    args.onFinally()
  }
}

export function captureDrawerLiveSelection(params: InlineChatDrawerActionsParams) {
  return params.captureLiveSelection
    ? params.captureLiveSelection()
    : captureLiveInlineChatSurfaceSelection({
        fileId: params.fileId,
        viewStateId: params.viewStateId,
        sectionKey: params.sectionKey,
        allowedSides: params.allowedSelectionSides,
        preferredSide: 'modified'
      })
}
