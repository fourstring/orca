import type { editor } from 'monaco-editor'
import {
  encodeDiffViewerModelPathPrefix,
  encodeManagedDiffModelUri,
  findOwnedDiffUriPrefix
} from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'

type DiffViewerModelPathInput = {
  modelKey: string
  modelOwnerKey?: string
  originalModelKey?: string
  modifiedModelKey?: string
  generationSuffix: string
  filePath?: string
  originalFilePath?: string
}

type DiffSectionModelPathInput = {
  worktreeKey: string
  sectionKey: string
  contentGeneration: number
  filePath?: string
  originalFilePath?: string
}

type DiffViewerModelPathPrefixes = {
  originalModelPathPrefix: string
  modifiedModelPathPrefix: string
}

export type DisposableMonacoModel = Pick<editor.ITextModel, 'dispose' | 'isAttachedToEditor'> & {
  uri: { toString(skipEncoding?: boolean): string }
}

export type MonacoModelRegistry<TModel extends DisposableMonacoModel = DisposableMonacoModel> = {
  Uri: {
    parse(value: string): unknown
  }
  editor: {
    getModel(uri: unknown): TModel | null
    getModels(): TModel[]
  }
}

export function getDiffViewerModelKey(fileId: string, tabId: string): string {
  return tabId === fileId ? fileId : `${fileId}::${tabId}`
}

export function getDiffViewerMonacoModelPathPrefixes(
  modelKey: string
): DiffViewerModelPathPrefixes {
  return {
    originalModelPathPrefix: encodeDiffViewerModelPathPrefix('original', modelKey),
    modifiedModelPathPrefix: encodeDiffViewerModelPathPrefix('modified', modelKey)
  }
}

export type DiffViewerModelPaths = { originalModelPath: string; modifiedModelPath: string }

// Views unmount while keeping their models, so a remount must know which pair it supersedes.
const lastDiffViewerModelPathsByOwner = new Map<string, Map<string, DiffViewerModelPaths>>()
// Persist large-diff generation across park/remount until actual tab close so saved undo is never disposed as superseded.
const largeDiffGenerationByOwner = new Map<string, Map<string, number>>()

export function recallDiffViewerLargeDiffGeneration(ownerKey: string, modelKey: string): number {
  return largeDiffGenerationByOwner.get(ownerKey)?.get(modelKey) ?? 0
}

export function advanceDiffViewerLargeDiffGeneration(ownerKey: string, modelKey: string): number {
  let byModelKey = largeDiffGenerationByOwner.get(ownerKey)
  if (!byModelKey) {
    byModelKey = new Map()
    largeDiffGenerationByOwner.set(ownerKey, byModelKey)
  }
  const next = (byModelKey.get(modelKey) ?? 0) + 1
  byModelKey.set(modelKey, next)
  return next
}

export function recallDiffViewerModelPaths(
  ownerKey: string,
  modelKey: string
): DiffViewerModelPaths | undefined {
  return lastDiffViewerModelPathsByOwner.get(ownerKey)?.get(modelKey)
}

export function rememberDiffViewerModelPaths(
  ownerKey: string,
  modelKey: string,
  paths: DiffViewerModelPaths
): void {
  let byModelKey = lastDiffViewerModelPathsByOwner.get(ownerKey)
  if (!byModelKey) {
    byModelKey = new Map()
    lastDiffViewerModelPathsByOwner.set(ownerKey, byModelKey)
  }
  byModelKey.set(modelKey, paths)
}

export function hasDiffViewerModelPaths(ownerKey: string): boolean {
  return lastDiffViewerModelPathsByOwner.has(ownerKey)
}

export function forgetDiffViewerTab(ownerKey: string, tabId: string): void {
  const modelKey = getDiffViewerModelKey(ownerKey, tabId)
  // An empty path map still tells the file's park and close sweeps to include Changes models.
  lastDiffViewerModelPathsByOwner.get(ownerKey)?.delete(modelKey)
  const generations = largeDiffGenerationByOwner.get(ownerKey)
  if (generations?.delete(modelKey) && generations.size === 0) {
    largeDiffGenerationByOwner.delete(ownerKey)
  }
}

export function forgetDiffViewerModelPaths(ownerKey: string): void {
  lastDiffViewerModelPathsByOwner.delete(ownerKey)
  largeDiffGenerationByOwner.delete(ownerKey)
}

export function getDiffViewerMonacoModelPaths({
  modelKey,
  modelOwnerKey = modelKey,
  originalModelKey,
  modifiedModelKey,
  generationSuffix,
  filePath,
  originalFilePath
}: DiffViewerModelPathInput): DiffViewerModelPaths {
  return {
    originalModelPath: encodeManagedDiffModelUri({
      side: 'original',
      ownerKey: modelOwnerKey,
      slotKey: originalModelKey ?? modelKey,
      generationSuffix,
      filePath: originalFilePath ?? filePath
    }),
    modifiedModelPath: encodeManagedDiffModelUri({
      side: 'modified',
      ownerKey: modelOwnerKey,
      slotKey: modifiedModelKey ?? modelKey,
      generationSuffix,
      filePath
    })
  }
}

export function getDiffSectionMonacoModelPaths({
  worktreeKey,
  sectionKey,
  contentGeneration,
  filePath,
  originalFilePath
}: DiffSectionModelPathInput): DiffViewerModelPaths {
  const generationSuffix = String(contentGeneration)
  return {
    originalModelPath: encodeManagedDiffModelUri({
      side: 'section-original',
      ownerKey: worktreeKey,
      slotKey: sectionKey,
      generationSuffix,
      filePath: originalFilePath ?? filePath
    }),
    modifiedModelPath: encodeManagedDiffModelUri({
      side: 'section-modified',
      ownerKey: worktreeKey,
      slotKey: sectionKey,
      generationSuffix,
      filePath
    })
  }
}

export function disposeUnattachedDiffViewerMonacoModels(
  monacoRegistry: MonacoModelRegistry,
  modelPaths: { originalModelPath: string; modifiedModelPath: string }
): void {
  disposeUnattachedMonacoModelPaths(monacoRegistry, [
    modelPaths.originalModelPath,
    modelPaths.modifiedModelPath
  ])
}

export function disposeUnattachedMonacoModelPaths(
  monacoRegistry: MonacoModelRegistry,
  modelPaths: readonly string[]
): void {
  for (const modelPath of modelPaths) {
    const model = monacoRegistry.editor.getModel(monacoRegistry.Uri.parse(modelPath))
    disposeUnattachedMonacoModel(model)
  }
}

/** Sweep owned prefixes in one registry pass; per-prefix scans multiply retained-model enumeration and URI allocations. */
export function disposeUnattachedMonacoModelsByPathPrefixes<
  TModel extends DisposableMonacoModel = DisposableMonacoModel
>(
  monacoRegistry: MonacoModelRegistry<TModel>,
  modelPathPrefixes: readonly string[],
  onAttachedModel?: (model: TModel, prefix: string) => void,
  isStillOwned: (prefix: string) => boolean = () => true,
  shouldDispose?: (model: TModel, prefix: string) => boolean
): void {
  if (modelPathPrefixes.length === 0) {
    return
  }

  const matchPrefix = createModelPathPrefixMatcher(modelPathPrefixes)
  for (const model of monacoRegistry.editor.getModels()) {
    const prefix = matchPrefix(model.uri)
    if (prefix !== undefined && isStillOwned(prefix)) {
      if (model.isAttachedToEditor()) {
        onAttachedModel?.(model, prefix)
      } else if (!shouldDispose || shouldDispose(model, prefix)) {
        model.dispose()
      }
    }
  }
}

export function createModelPathPrefixMatcher(
  modelPathPrefixes: Iterable<string>
): (uri: DisposableMonacoModel['uri']) => string | undefined {
  const ownedPrefixes = new Set(modelPathPrefixes)
  let shortestPrefixLength = Number.POSITIVE_INFINITY
  let longestPrefixLength = 0
  for (const prefix of ownedPrefixes) {
    shortestPrefixLength = Math.min(shortestPrefixLength, prefix.length)
    longestPrefixLength = Math.max(longestPrefixLength, prefix.length)
  }

  const bounds = { shortestPrefixLength, longestPrefixLength }
  // Uri.parse can expose decoded or encoded tab IDs. Both forms include the diff: scheme.
  return (uri) =>
    findOwnedDiffUriPrefix(uri.toString(true), ownedPrefixes, bounds) ??
    findOwnedDiffUriPrefix(uri.toString(), ownedPrefixes, bounds)
}

function disposeUnattachedMonacoModel(model: DisposableMonacoModel | null): void {
  if (!model || model.isAttachedToEditor()) {
    return
  }

  model.dispose()
}
