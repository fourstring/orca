const targetReaderByWrapper = new WeakMap<(...args: never[]) => unknown, () => unknown>()

/** Record how to resolve a cached `appStoreActions` wrapper back to the live store method. */
export function registerAppStoreActionWrapper(
  wrapper: (...args: never[]) => unknown,
  readTarget: () => unknown
): void {
  targetReaderByWrapper.set(wrapper, readTarget)
}

/** Resolve a cached `appStoreActions` wrapper back to the current underlying store action function. */
export function unwrapAppStoreAction<T extends (...args: never[]) => unknown>(fn: T): T {
  const readTarget = targetReaderByWrapper.get(fn)
  if (!readTarget) {
    return fn
  }
  try {
    const action = readTarget()
    if (typeof action === 'function') {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: wrapper was minted for the same AppState method signature as T.
      return action as T
    }
  } catch {
    // Fall back to wrapper identity if store state is unavailable.
  }
  return fn
}
