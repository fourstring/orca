export type ReachableModuleGraphNode = {
  readonly isEntry?: boolean
  readonly importedIds: readonly string[]
  readonly dynamicallyImportedIds: readonly string[]
}

export type ModuleInfoLookup = (id: string) => ReachableModuleGraphNode | null

export function collectReachableModules(
  startIds: Iterable<string>,
  getModuleInfo: ModuleInfoLookup,
  includeDynamic: boolean
): Set<string> {
  const visited = new Set<string>()
  const stack = [...startIds]
  while (stack.length > 0) {
    const id = stack.pop()!
    const info = visited.has(id) ? null : getModuleInfo(id)
    if (!info) {
      continue
    }
    visited.add(id)
    const deps = includeDynamic
      ? [...info.importedIds, ...info.dynamicallyImportedIds]
      : info.importedIds
    for (const dep of deps) {
      if (!visited.has(dep)) {
        stack.push(dep)
      }
    }
  }
  return visited
}
