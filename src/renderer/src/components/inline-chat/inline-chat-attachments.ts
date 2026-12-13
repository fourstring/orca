import type { AgentSessionAttachmentPathUploadResult } from '../../../../shared/agent-session/agent-session-attachments'
import { formatNativeChatFileReference } from '../../../../shared/native-chat/input/composer/agent-image-paste'
import { isAgentInlineImagePath } from '../../../../shared/native-chat/input/composer/agent-inline-image-types'
import {
  prepareNativeChatSessionAttachmentUpload,
  uploadNativeChatSessionAttachmentPaths
} from '@/components/native-chat/attachments/uploads/native-chat-session-attachment-upload'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { requireInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import { getRuntimeEnvironmentRevision } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import type { InlineChatFloatingThreadWindowState } from '@/store/slices/inline-chat/inline-chat-store-types'
import { isInlineChatCurrent } from './inline-chat-floating-owner'

export function inlineChatMessage(text: string, paths: string[]) {
  const references = paths
    .filter((path) => !isAgentInlineImagePath(path))
    .map(formatNativeChatFileReference)
  return {
    text: [text, ...references].filter(Boolean).join('\n'),
    attachments: paths.filter(isAgentInlineImagePath).map((path) => ({ path, previewUri: path }))
  }
}

export async function inlineChatAttachmentPaths(
  win: InlineChatFloatingThreadWindowState,
  paths: string[],
  active: () => boolean
): Promise<string[]> {
  const target = requireInlineChatRpcTarget(win.hostId)
  if (target.kind === 'local') {
    return paths
  }
  const pairingRevision = getRuntimeEnvironmentRevision(target.environmentId)
  const failure = getInlineChatCopy().attachmentFailed
  const valid = () =>
    active() &&
    isInlineChatCurrent(win) &&
    getRuntimeEnvironmentRevision(target.environmentId) === pairingRevision
  if (pairingRevision === undefined || !valid()) {
    throw new Error(failure)
  }
  const prepared = await prepareNativeChatSessionAttachmentUpload({
    kind: 'runtime-session',
    environmentId: target.environmentId,
    pairingRevision,
    sessionId: win.sessionId
  })
  if (!prepared.ok || !valid()) {
    throw new Error(prepared.ok ? failure : prepared.notice)
  }
  const result = await uploadNativeChatSessionAttachmentPaths(paths, prepared.target)
  const stored = valid() && orderedInlineChatUploadPaths(paths, result)
  if (!stored) {
    throw new Error(failure)
  }
  return stored
}

export function orderedInlineChatUploadPaths(
  paths: readonly string[],
  { uploaded, failed, skipped }: AgentSessionAttachmentPathUploadResult
): string[] | null {
  if (
    failed.length ||
    skipped.length ||
    uploaded.length !== paths.length ||
    paths.some(
      (path, index) => uploaded[index]?.sourcePath !== path || !uploaded[index].path?.trim()
    )
  ) {
    return null
  }
  return uploaded.map((item) => item.path)
}
