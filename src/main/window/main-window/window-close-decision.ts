export type WindowCloseAction = 'allow-confirmed' | 'bypass-gone' | 'request-confirmation'

export type PrimaryToAuxiliaryCloseSignal =
  | 'primary-close-confirmed'
  | 'primary-bypass-gone'
  | 'primary-close-requested'

export type WindowCloseState = {
  /** The renderer already replied to window:close-requested and called close(). */
  windowCloseConfirmed: boolean
  /** webContents emitted render-process-gone (the process is truly gone). */
  rendererProcessGone: boolean
  /** Electron reports the webContents as crashed (isCrashed()). */
  isRendererCrashed: boolean
}

/** Only confirmed or truly gone/crashed renderers bypass save/process guards (#5787/#5144/#5314). Hung-but-live renderers must answer; app quit bounds that wait separately, ordinary close does not. */
export function resolveWindowCloseAction(state: WindowCloseState): WindowCloseAction {
  if (state.windowCloseConfirmed) {
    return 'allow-confirmed'
  }
  if (state.rendererProcessGone || state.isRendererCrashed) {
    return 'bypass-gone'
  }
  return 'request-confirmation'
}

export function resolvePrimaryToAuxiliaryCloseSignal(
  action: WindowCloseAction
): PrimaryToAuxiliaryCloseSignal {
  if (action === 'allow-confirmed') {
    return 'primary-close-confirmed'
  }
  return action === 'bypass-gone' ? 'primary-bypass-gone' : 'primary-close-requested'
}
