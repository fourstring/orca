export type PreventableWindowEventLike = {
  readonly defaultPrevented: boolean
}

export type CloseStateWebContentsLike = {
  isDestroyed: () => boolean
  on(event: 'will-prevent-unload', listener: (event: PreventableWindowEventLike) => void): unknown
  removeListener(
    event: 'will-prevent-unload',
    listener: (event: PreventableWindowEventLike) => void
  ): unknown
}

export type CloseStateWindowLike = {
  isDestroyed: () => boolean
  readonly webContents: CloseStateWebContentsLike
  on(event: 'close', listener: (event: PreventableWindowEventLike) => void): unknown
  once(event: 'closed', listener: () => void): unknown
  removeListener(event: 'close', listener: (event: PreventableWindowEventLike) => void): unknown
  removeListener(event: 'closed', listener: () => void): unknown
}

export type ReversibleWindowCloseState = {
  readonly isClosing: () => boolean
  readonly isPermanentlyClosed: () => boolean
  readonly suspendCloseTeardown: () => void
  readonly resumeAfterAbortedClose: () => void
  readonly dispose: () => void
}

export type ReversibleWindowCloseStateOptions = {
  isExternalClosing?: () => boolean
  onUnpreventedClose?: () => void
  onCloseVetoed?: () => void
}

/**
 * Tracks closing state across vetoed `'close'` events and renderer `beforeunload` vetoes.
 * Only `'closed'` locks the state permanently; prevented closes roll back cleanly.
 */
export function createReversibleWindowCloseState(
  window: CloseStateWindowLike,
  options?: ReversibleWindowCloseStateOptions
): ReversibleWindowCloseState {
  const contents = window.webContents
  let permanentlyClosed = false
  let teardownSuspended = false
  let pendingCloseEvent: PreventableWindowEventLike | null = null
  let closeGeneration = 0
  let disposed = false

  const isCloseActive = (): boolean =>
    pendingCloseEvent !== null && !pendingCloseEvent.defaultPrevented

  const onClose = (event: PreventableWindowEventLike): void => {
    if (permanentlyClosed || disposed) {
      return
    }
    const generation = ++closeGeneration
    pendingCloseEvent = event
    // Evaluate after all synchronous `'close'` listeners finish so downstream `preventDefault()` wins.
    queueMicrotask(() => {
      if (permanentlyClosed || disposed || closeGeneration !== generation) {
        return
      }
      if (event.defaultPrevented) {
        pendingCloseEvent = null
        options?.onCloseVetoed?.()
      } else {
        options?.onUnpreventedClose?.()
      }
    })
  }

  const onWillPreventUnload = (event: PreventableWindowEventLike): void => {
    if (permanentlyClosed || disposed) {
      return
    }
    const generation = closeGeneration
    // Renderer veto stands unless a main listener (e.g. WSL move reload) overrides it with preventDefault().
    queueMicrotask(() => {
      if (permanentlyClosed || disposed || closeGeneration !== generation) {
        return
      }
      if (!event.defaultPrevented) {
        pendingCloseEvent = null
        options?.onCloseVetoed?.()
      }
    })
  }

  const dispose = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    if (!window.isDestroyed()) {
      window.removeListener('close', onClose)
      window.removeListener('closed', onClosed)
    }
    if (!contents.isDestroyed()) {
      contents.removeListener('will-prevent-unload', onWillPreventUnload)
    }
  }

  const onClosed = (): void => {
    permanentlyClosed = true
    pendingCloseEvent = null
    dispose()
  }

  window.on('close', onClose)
  window.once('closed', onClosed)
  contents.on('will-prevent-unload', onWillPreventUnload)

  return {
    isClosing: () =>
      permanentlyClosed ||
      teardownSuspended ||
      isCloseActive() ||
      options?.isExternalClosing?.() === true,
    isPermanentlyClosed: () => permanentlyClosed,
    suspendCloseTeardown: () => {
      if (!permanentlyClosed) {
        teardownSuspended = true
      }
    },
    resumeAfterAbortedClose: () => {
      if (!permanentlyClosed) {
        teardownSuspended = false
        pendingCloseEvent = null
      }
    },
    dispose
  }
}
