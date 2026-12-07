import { windowRegistry } from '../registry/managed-window-registry'

export type WorkbenchFanoutWebContentsCandidate = {
  readonly id?: number
  isDestroyed?: () => boolean
  send: (channel: string, ...args: unknown[]) => void
}

export type WorkbenchFanoutWindowCandidate = {
  readonly id?: number
  isDestroyed: () => boolean
  isVisible?: () => boolean
  isMinimized?: () => boolean
  readonly webContents: WorkbenchFanoutWebContentsCandidate
}

export function isLiveWorkbenchWindowCandidate(
  win: WorkbenchFanoutWindowCandidate | null | undefined
): win is WorkbenchFanoutWindowCandidate {
  if (!win || win.isDestroyed()) {
    return false
  }
  const contents = win.webContents
  return (
    Boolean(contents) && (typeof contents.isDestroyed !== 'function' || !contents.isDestroyed())
  )
}

function isShowingWorkbenchWindowCandidate(
  win: WorkbenchFanoutWindowCandidate | null | undefined
): boolean {
  return (
    isLiveWorkbenchWindowCandidate(win) &&
    (typeof win.isVisible !== 'function' || win.isVisible()) &&
    (typeof win.isMinimized !== 'function' || !win.isMinimized())
  )
}

function listLiveWorkbenchWindowsWithFallback(
  fallbackWindow?: WorkbenchFanoutWindowCandidate | null
): WorkbenchFanoutWindowCandidate[] {
  const result: WorkbenchFanoutWindowCandidate[] = []
  const seenWindowIds = new Set<number>()
  const seenContentsIds = new Set<number>()
  const seenContents = new Set<unknown>()

  const add = (candidate: WorkbenchFanoutWindowCandidate | null | undefined): void => {
    if (!isLiveWorkbenchWindowCandidate(candidate)) {
      return
    }
    const contents = candidate.webContents
    if (
      seenContents.has(contents) ||
      (typeof candidate.id === 'number' && seenWindowIds.has(candidate.id)) ||
      (typeof contents.id === 'number' && seenContentsIds.has(contents.id))
    ) {
      return
    }
    seenContents.add(contents)
    if (typeof candidate.id === 'number') {
      seenWindowIds.add(candidate.id)
    }
    if (typeof contents.id === 'number') {
      seenContentsIds.add(contents.id)
    }
    result.push(candidate)
  }

  for (const win of windowRegistry.listWorkbenchWindows()) {
    add(win)
  }
  add(fallbackWindow)
  return result
}

export function hasLiveWorkbenchWindowTarget(
  fallbackWindow?: WorkbenchFanoutWindowCandidate | null
): boolean {
  return (
    windowRegistry.listWorkbenchWebContents().length > 0 ||
    isLiveWorkbenchWindowCandidate(fallbackWindow)
  )
}

export function hasShowingWorkbenchWindowTarget(
  fallbackWindow?: WorkbenchFanoutWindowCandidate | null
): boolean {
  return listLiveWorkbenchWindowsWithFallback(fallbackWindow).some((win) =>
    isShowingWorkbenchWindowCandidate(win)
  )
}

export function broadcastWorkbenchDataFanout(
  channel: string,
  args: readonly unknown[] = [],
  options?: {
    fallbackWindow?: WorkbenchFanoutWindowCandidate | null
    fallbackWindows?: readonly (WorkbenchFanoutWindowCandidate | null | undefined)[]
    excludeWebContentsId?: number
  }
): boolean {
  const excludeId = options?.excludeWebContentsId
  const seenContentsIds = new Set<number>()
  const seenContents = new Set<unknown>()
  let delivered = false

  const deliver = (contents: WorkbenchFanoutWebContentsCandidate): void => {
    if (
      seenContents.has(contents) ||
      (typeof contents.id === 'number' && seenContentsIds.has(contents.id))
    ) {
      return
    }
    seenContents.add(contents)
    if (typeof contents.id === 'number') {
      seenContentsIds.add(contents.id)
    }
    if (excludeId !== undefined && contents.id === excludeId) {
      return
    }
    try {
      contents.send(channel, ...args)
      delivered = true
    } catch {
      // Disposed frames during window teardown must not abort delivery to sibling workbench windows.
    }
  }

  const registeredContents = windowRegistry.listWorkbenchWebContents()
  for (const contents of registeredContents) {
    deliver(contents)
  }
  if (isLiveWorkbenchWindowCandidate(options?.fallbackWindow)) {
    deliver(options.fallbackWindow.webContents)
  }
  if (registeredContents.length === 0 && !options?.fallbackWindow && options?.fallbackWindows) {
    for (const win of options.fallbackWindows) {
      if (isLiveWorkbenchWindowCandidate(win)) {
        deliver(win.webContents)
      }
    }
  }
  return delivered
}

export function createPrimaryBackedWorkbenchFanoutSender(
  sendToPrimary: (channel: string, ...values: unknown[]) => boolean,
  getPrimaryWebContentsId: () => number | undefined
): (channel: string, ...values: unknown[]) => boolean {
  return (channel, ...values) => {
    const primarySent = sendToPrimary(channel, ...values)
    const primaryContentsId = getPrimaryWebContentsId()
    const auxiliarySent = broadcastWorkbenchDataFanout(
      channel,
      values,
      typeof primaryContentsId === 'number'
        ? { excludeWebContentsId: primaryContentsId }
        : undefined
    )
    return primarySent || auxiliarySent
  }
}
