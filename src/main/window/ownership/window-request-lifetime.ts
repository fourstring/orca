export function joinWindowRequest<Key, Result>(
  inFlight: Map<Key, Promise<Result>>,
  key: Key,
  dispatch: () => Promise<Result>
): Promise<Result> {
  const existing = inFlight.get(key)
  if (existing) {
    return existing
  }
  const promise = dispatch().finally(() => {
    if (inFlight.get(key) === promise) {
      inFlight.delete(key)
    }
  })
  inFlight.set(key, promise)
  return promise
}

export function waitForWindowAck<Result>(
  timeoutMs: number,
  timeout: Result,
  gone: Result,
  onceGone: (listener: () => void) => () => void,
  register: (settle: (result: Result) => void) => () => void,
  send: () => void
): Promise<Result> {
  return new Promise<Result>((resolve) => {
    let done = false
    const settle = (result: Result): void => {
      if (!done) {
        done = true
        clearTimeout(timer)
        unsubscribe()
        remove()
        resolve(result)
      }
    }
    const timer = setTimeout(() => settle(timeout), timeoutMs)
    timer.unref?.()
    const unsubscribe = onceGone(() => settle(gone))
    const remove = register(settle)
    try {
      send()
    } catch {
      settle(gone)
    }
  })
}
