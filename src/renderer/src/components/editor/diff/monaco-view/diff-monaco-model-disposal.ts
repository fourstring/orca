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

export type MonacoModelRegistry = {
  Uri: {
    parse(value: string): unknown
  }
  editor: {
    getModel(uri: unknown): DisposableMonacoModel | null
    getModels(): DisposableMonacoModel[]
  }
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

export function forgetDiffViewerModelPaths(ownerKey: string): void {
  lastDiffViewerModelPathsByOwner.delete(ownerKey)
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
export function disposeUnattachedMonacoModelsByPathPrefixes(
  monacoRegistry: MonacoModelRegistry,
  modelPathPrefixes: readonly string[],
  onAttachedModel?: (model: DisposableMonacoModel, prefix: string) => void,
  isStillOwned: (prefix: string) => boolean = () => true
): void {
  if (modelPathPrefixes.length === 0) {
    return
  }

  const ownedPrefixes = new Set(modelPathPrefixes)
  let shortestPrefixLength = Number.POSITIVE_INFINITY
  let longestPrefixLength = 0
  for (const prefix of ownedPrefixes) {
    shortestPrefixLength = Math.min(shortestPrefixLength, prefix.length)
    longestPrefixLength = Math.max(longestPrefixLength, prefix.length)
  }

  const bounds = { shortestPrefixLength, longestPrefixLength }
  for (const model of monacoRegistry.editor.getModels()) {
    // Uri.parse can expose decoded or encoded tab IDs; match both renderings.
    const prefix =
      findOwnedDiffUriPrefix(model.uri.toString(true), ownedPrefixes, bounds) ??
      findOwnedDiffUriPrefix(model.uri.toString(), ownedPrefixes, bounds)
    if (prefix !== undefined && isStillOwned(prefix)) {
      if (model.isAttachedToEditor()) {
        onAttachedModel?.(model, prefix)
      } else {
        model.dispose()
      }
    }
  }
}

function disposeUnattachedMonacoModel(model: DisposableMonacoModel | null): void {
  if (!model || model.isAttachedToEditor()) {
    return
  }

  model.dispose()
}
