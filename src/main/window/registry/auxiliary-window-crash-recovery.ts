import { isCrashReportReason } from '../../../shared/crash-reporting/crash-reporting'
import type { WindowSlotKey } from '../../../shared/multi-window/window-descriptor-types'
import { shouldRecoverRendererAfterProcessGone } from '../../crash-reporting/process-exits/process-gone-classification'
import * as RecoveryBreaker from '../../crash-reporting/recovery/renderer-recovery-circuit-breaker'
import { createRendererLaunchFailureBackoff } from '../renderer-recovery/renderer-launch-failure-backoff'
import {
  createReversibleWindowCloseState,
  type CloseStateWebContentsLike,
  type CloseStateWindowLike,
  type ReversibleWindowCloseState
} from './auxiliary-window-close-state'

const AUXILIARY_CRASH_RECOVERY_BASE_DELAY_MS = 250

export type CrashRecoverableWebContentsLike = CloseStateWebContentsLike & {
  reload: () => void
  on(event: 'did-finish-load', listener: () => void): unknown
  on(
    event: 'render-process-gone',
    listener: (event: unknown, details: { readonly reason: string }) => void
  ): unknown
  removeListener(event: 'did-finish-load', listener: () => void): unknown
  removeListener(
    event: 'render-process-gone',
    listener: (event: unknown, details: { readonly reason: string }) => void
  ): unknown
}

export type CrashRecoverableWindowLike = CloseStateWindowLike & {
  readonly webContents: CrashRecoverableWebContentsLike
}

export type AuxiliaryCrashRecoveryOptions = {
  isAppQuitting?: () => boolean
  closeState?: ReversibleWindowCloseState
}

/** Independently reloads a crashed auxiliary renderer without affecting the primary window. */
export function installAuxiliaryRenderProcessGoneRecovery(
  window: CrashRecoverableWindowLike,
  slotKey: WindowSlotKey,
  options?: AuxiliaryCrashRecoveryOptions
): { dispose: () => void } {
  const contents = window.webContents
  const isAppQuitting = options?.isAppQuitting ?? (() => false)
  const circuitBreaker = new RecoveryBreaker.RendererRecoveryCircuitBreaker({
    windowMs: RecoveryBreaker.DEFAULT_RENDERER_RECOVERY_WINDOW_MS,
    maxRecoveries: RecoveryBreaker.DEFAULT_RENDERER_RECOVERY_MAX_RECOVERIES
  })
  const launchFailureBackoff = createRendererLaunchFailureBackoff()
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const clearTimer = (): void => {
    if (recoveryTimer !== null) {
      clearTimeout(recoveryTimer)
      recoveryTimer = null
    }
  }

  const ownsCloseState = options?.closeState === undefined
  const closeState =
    options?.closeState ??
    createReversibleWindowCloseState(window, {
      onUnpreventedClose: clearTimer
    })

  const isInactive = (): boolean =>
    disposed ||
    closeState.isClosing() ||
    isAppQuitting() ||
    window.isDestroyed() ||
    contents.isDestroyed()

  const onLoad = (): void => {
    clearTimer()
    launchFailureBackoff.reset()
  }

  const nextRecoveryDelayMs = (reason: string): number | null => {
    if (reason === 'launch-failed') {
      return launchFailureBackoff.nextDelayMs()
    }
    const attempt = circuitBreaker.registerRecoveryAttempt(Date.now())
    return attempt.allowed
      ? AUXILIARY_CRASH_RECOVERY_BASE_DELAY_MS * 2 ** (attempt.recentRecoveryCount - 1)
      : null
  }

  const onGone = (_event: unknown, details: { readonly reason: string } | undefined): void => {
    if (
      isInactive() ||
      recoveryTimer !== null ||
      !details ||
      !isCrashReportReason(details.reason) ||
      !shouldRecoverRendererAfterProcessGone({ reason: details.reason, expectedTeardown: 'none' })
    ) {
      return
    }
    const delayMs = nextRecoveryDelayMs(details.reason)
    if (delayMs === null) {
      console.warn(`[multi-window] Auxiliary recovery budget exhausted for ${slotKey}`)
      return
    }
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null
      if (!isInactive()) {
        contents.reload()
      }
    }, delayMs)
    recoveryTimer.unref?.()
  }

  contents.on('did-finish-load', onLoad)
  contents.on('render-process-gone', onGone)

  const dispose = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    clearTimer()
    if (ownsCloseState) {
      closeState.dispose()
    }
    if (!contents.isDestroyed()) {
      contents.removeListener('did-finish-load', onLoad)
      contents.removeListener('render-process-gone', onGone)
    }
  }
  window.once('closed', dispose)
  return { dispose }
}
