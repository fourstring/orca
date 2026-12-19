import type { editor as monacoEditor } from 'monaco-editor'
import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { isUtf8ByteLengthWithinLimit } from '../../../../../shared/text/utf8-byte-limits'
import {
  registerInlineChatSurface,
  type InlineChatSurfaceRegistrationDescriptor,
  type VerifiedInlineChatSelectionTarget
} from '@/components/inline-chat/surface-registry'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { useAppStore } from '@/store/index'
import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'
import type { FloatingInlineChatOffer } from './editor-selection-agent-menu-state'
import type { MonacoSelectionMeta } from './editor-surface-selection-readers'
import {
  hasFastMonacoPrimaryInlineChatSelection,
  hasValidMonacoPrimaryInlineChatSelection,
  readMonacoPrimaryInlineChatSelection
} from './inline-chat-monaco-selection-reader'
import { resolveInlineChatSelectionEligibility } from './inline-chat-selection-eligibility'
import {
  buildInlineChatFloatingOffer,
  doesInlineChatOwnerMatchSnapshot,
  flushInlineChatDirtySourceIfRegistered,
  isInlineChatBufferCompatibleWithSource,
  openVerifiedInlineChatSelection,
  readMonacoModelValue,
  readMonacoModelValueWithBom,
  resolveVerifiedInlineChatSelectionPayload,
  type InlineChatOfferOwnerSnapshot,
  type MonacoInlineChatBindingEditor
} from './inline-chat-selection-opener'

const CAPABILITY_RETRY_COOLDOWN_MS = 10_000

export type MonacoInlineChatBindingMeta = MonacoSelectionMeta

export type MonacoInlineChatActionBinding = {
  readonly trigger: () => boolean
  readonly buildOffer: (meta: MonacoInlineChatBindingMeta) => FloatingInlineChatOffer | null
  readonly syncAvailability: (syncOptions?: {
    readonly exact?: boolean
    readonly touchActivity?: boolean
  }) => void
  readonly dispose: () => void
}

const readModelVersion = (model: monacoEditor.ITextModel | null): number | null =>
  model && typeof model.getVersionId === 'function' ? model.getVersionId() : null

/** Exclusively registers the Monaco `orca.inlineChat.open` action and reactive availability context key. */
export function installMonacoInlineChatActionBinding(args: {
  readonly editor: MonacoInlineChatBindingEditor
  readonly getMeta: () => MonacoInlineChatBindingMeta
  readonly dismissOffer: () => void
}): MonacoInlineChatActionBinding {
  const { editor: editorInstance, getMeta, dismissOffer } = args
  const domNode = editorInstance.getContainerDomNode()
  const availableKey = editorInstance.createContextKey?.<boolean>('orcaInlineChatAvailable', false)
  const failedProbeTimestamps = new Map<string, number>()
  let cachedDraftLimitCheck: { readonly text: string; readonly withinLimit: boolean } | null = null
  let disposed = false
  let trackedHostId: string | null = null

  const readModelFileText = (
    model: monacoEditor.ITextModel | null,
    meta: MonacoInlineChatBindingMeta
  ): string | undefined =>
    model ? (meta.readModelFileText?.(model) ?? readMonacoModelValueWithBom(model)) : undefined
  const getModelLiveText = () => readModelFileText(editorInstance.getModel(), getMeta())
  const resolveMetaEligibility = (meta: MonacoInlineChatBindingMeta) =>
    resolveInlineChatSelectionEligibility({
      state: useAppStore.getState(),
      relativePath: meta.relativePath,
      worktreeId: meta.worktreeId,
      side: meta.side,
      context: meta.inlineChat
    })

  const isLiveDraftWithinLimit = (liveText: string, exact: boolean): boolean => {
    if (liveText.length > MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES) {
      return false
    }
    if (cachedDraftLimitCheck?.text === liveText) {
      return cachedDraftLimitCheck.withinLimit
    }
    if (!exact) {
      return true
    }
    const withinLimit = isUtf8ByteLengthWithinLimit(liveText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
    cachedDraftLimitCheck = { text: liveText, withinLimit }
    return withinLimit
  }

  const satisfiesProvenLiveDraft = (
    meta: MonacoInlineChatBindingMeta,
    eligible: ReturnType<typeof resolveMetaEligibility>,
    verifyModelText: boolean
  ): boolean =>
    eligible !== null &&
    (!meta.requireProvenLiveDraft ||
      (typeof eligible.liveText === 'string' &&
        isLiveDraftWithinLimit(eligible.liveText, verifyModelText))) &&
    (!verifyModelText ||
      isInlineChatBufferCompatibleWithSource(
        readMonacoModelValue(editorInstance.getModel()),
        eligible,
        meta.requireProvenLiveDraft === true,
        eligible.liveText,
        readModelFileText(editorInstance.getModel(), meta)
      ))

  const captureFreshSelection = (
    expectedOwner?: InlineChatOfferOwnerSnapshot
  ): VerifiedInlineChatSelectionTarget | null => {
    if (disposed) {
      return null
    }
    const initial = resolveMetaEligibility(getMeta())
    if (!initial || (expectedOwner && !doesInlineChatOwnerMatchSnapshot(initial, expectedOwner))) {
      return null
    }
    if (
      !initial.isDiffOriginalSide &&
      (initial.viewTarget.kind === 'working-tree' || initial.viewTarget.kind === 'folder') &&
      initial.dirtySourceFileId
    ) {
      flushInlineChatDirtySourceIfRegistered(initial.dirtySourceFileId)
    }

    const meta = getMeta()
    const eligible = resolveMetaEligibility(meta)
    const modelBefore = editorInstance.getModel()
    if (
      !eligible ||
      !modelBefore ||
      (expectedOwner && !doesInlineChatOwnerMatchSnapshot(eligible, expectedOwner))
    ) {
      return null
    }
    const versionBefore = readModelVersion(modelBefore)
    const primary = readMonacoPrimaryInlineChatSelection(editorInstance, meta)
    const modelAfter = editorInstance.getModel()
    if (!primary || modelAfter !== modelBefore || readModelVersion(modelAfter) !== versionBefore) {
      return null
    }
    return resolveVerifiedInlineChatSelectionPayload({
      selection: primary,
      context: meta.inlineChat,
      ...(meta.requireProvenLiveDraft ? {} : { getFallbackLiveText: getModelLiveText }),
      expectedBufferText: readMonacoModelValue(modelAfter),
      expectedBufferWithBomText: readModelFileText(modelAfter, meta),
      requireProvenLiveDraft: meta.requireProvenLiveDraft,
      expectedOwner
    })
  }

  const hasSelection = (exact: boolean): boolean =>
    exact
      ? hasValidMonacoPrimaryInlineChatSelection(editorInstance)
      : hasFastMonacoPrimaryInlineChatSelection(editorInstance)

  const isEligibleForSelection = (exact: boolean): boolean => {
    if (disposed || !hasSelection(exact)) {
      return false
    }
    const meta = getMeta()
    const eligible = resolveMetaEligibility(meta)
    return (
      eligible !== null &&
      eligible.capabilities?.supported !== false &&
      satisfiesProvenLiveDraft(meta, eligible, exact)
    )
  }

  const buildSurfaceDescriptor = (
    meta: MonacoInlineChatBindingMeta
  ): InlineChatSurfaceRegistrationDescriptor => ({
    fileId: meta.inlineChat?.fileId ?? meta.inlineChat?.openFile?.id ?? null,
    viewStateId: meta.viewStateId ?? null,
    sectionKey: meta.sectionKey ?? null,
    side: meta.side ?? null,
    surfaceKind:
      meta.inlineChat?.surfaceKind ??
      (meta.side === 'original'
        ? 'monaco-diff-original'
        : meta.side === 'modified'
          ? 'monaco-diff-modified'
          : 'monaco-file'),
    effectiveDiffLayout: meta.effectiveDiffLayout ?? null,
    hasFastSelection: () => isEligibleForSelection(false),
    hasLiveSelection: () => isEligibleForSelection(true),
    captureVerifiedSelection: () => captureFreshSelection()
  })

  const surfaceRegistration = registerInlineChatSurface(buildSurfaceDescriptor(getMeta()))

  const syncAvailability = (syncOptions?: {
    readonly exact?: boolean
    readonly touchActivity?: boolean
  }): void => {
    if (disposed) {
      return
    }
    const meta = getMeta()
    const { exact = false, touchActivity = false } = syncOptions ?? {}
    const descriptor = buildSurfaceDescriptor(meta)
    if (!hasSelection(exact)) {
      trackedHostId = null
      availableKey?.set(false)
      surfaceRegistration.sync(descriptor, { touchActivity, selectionHint: false })
      return
    }
    const eligible = resolveMetaEligibility(meta)
    const draftQualified = satisfiesProvenLiveDraft(meta, eligible, exact)
    trackedHostId = draftQualified ? (eligible?.hostId ?? null) : null
    surfaceRegistration.sync(descriptor, {
      touchActivity,
      selectionHint:
        draftQualified && eligible !== null && eligible.capabilities?.supported !== false
    })
    if (!eligible || !draftQualified) {
      return void availableKey?.set(false)
    }
    if (eligible.capabilities !== undefined) {
      failedProbeTimestamps.delete(eligible.hostId)
      return void availableKey?.set(eligible.capabilities.supported)
    }
    const failedAt = failedProbeTimestamps.get(eligible.hostId)
    if (failedAt !== undefined && Date.now() - failedAt < CAPABILITY_RETRY_COOLDOWN_MS) {
      return void availableKey?.set(false)
    }
    failedProbeTimestamps.delete(eligible.hostId)
    availableKey?.set(true)
    const hostId = eligible.hostId
    const markProbeFailed = (): void => {
      failedProbeTimestamps.set(hostId, Date.now())
      if (!disposed && trackedHostId === hostId) {
        availableKey?.set(false)
      }
    }
    void useAppStore
      .getState()
      .loadInlineChatCapabilities(hostId)
      .then((c) => (!c.supported ? markProbeFailed() : undefined), markProbeFailed)
  }

  const onContextMenu = (): void => {
    failedProbeTimestamps.clear()
    syncAvailability({ exact: true })
  }

  const openFromFreshSelection = (
    viewStateId: MonacoInlineChatBindingMeta['viewStateId'],
    expectedOwner?: InlineChatOfferOwnerSnapshot
  ): boolean => {
    const verified = captureFreshSelection(expectedOwner)
    if (
      !verified ||
      viewStateId !== getMeta().viewStateId ||
      !openVerifiedInlineChatSelection(verified, viewStateId)
    ) {
      return false
    }
    dismissOffer()
    return true
  }
  const trigger = (): boolean => openFromFreshSelection(getMeta().viewStateId)
  const buildOffer = (meta: MonacoInlineChatBindingMeta): FloatingInlineChatOffer | null =>
    buildInlineChatFloatingOffer({
      relativePath: meta.relativePath,
      worktreeId: meta.worktreeId,
      side: meta.side,
      context: meta.inlineChat,
      canOfferSelection: () =>
        hasSelection(true) && satisfiesProvenLiveDraft(meta, resolveMetaEligibility(meta), true),
      openFresh: (expected) => openFromFreshSelection(meta.viewStateId, expected)
    })

  const actionSub = editorInstance.addAction?.({
    id: 'orca.inlineChat.open',
    label: getInlineChatCopy().openAction,
    precondition: 'editorHasSelection && orcaInlineChatAvailable',
    contextMenuGroupId: '9_cutcopypaste',
    contextMenuOrder: 7,
    run: () => void trigger()
  })
  const touchFocusActivity = (): void => syncAvailability({ touchActivity: true })
  const focusTextSub = editorInstance.onDidFocusEditorText?.(touchFocusActivity)
  const focusWidgetSub = editorInstance.onDidFocusEditorWidget?.(touchFocusActivity) ?? null
  domNode.addEventListener('contextmenu', onContextMenu, true)
  let prev = useAppStore.getState()
  const unsubscribeStore = subscribeAppStoreKeys(
    ['inlineChatCapabilitiesByHost', 'openFiles', 'activeFileId', 'editorDrafts'],
    () => {
      const next = useAppStore.getState()
      const changed =
        next.inlineChatCapabilitiesByHost !== prev.inlineChatCapabilitiesByHost ||
        next.openFiles !== prev.openFiles ||
        next.activeFileId !== prev.activeFileId ||
        (getMeta().requireProvenLiveDraft === true && next.editorDrafts !== prev.editorDrafts)
      prev = next
      if (changed && !editorInstance.getSelection?.()?.isEmpty()) {
        syncAvailability()
      }
    }
  )
  syncAvailability()
  const dispose = (): void => {
    ;[disposed, trackedHostId, cachedDraftLimitCheck] = [true, null, null]
    failedProbeTimestamps.clear()
    ;[surfaceRegistration, actionSub, focusTextSub, focusWidgetSub].forEach((s) => s?.dispose())
    domNode.removeEventListener('contextmenu', onContextMenu, true)
    unsubscribeStore()
  }
  return { trigger, buildOffer, syncAvailability, dispose }
}
