import type { z } from 'zod'
import type {
  InlineChatCapabilities,
  InlineChatCreateResult,
  InlineChatDeleteResult,
  InlineChatForkResult,
  InlineChatReanchorResult,
  ResolvedInlineChatThread,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import type {
  InlineChatBranchInWorkspaceParams,
  InlineChatCreateParams,
  InlineChatDeleteAnchorParams,
  InlineChatDeleteThreadParams,
  InlineChatForkParams,
  InlineChatReanchorParams,
  InlineChatRenameThreadParams,
  InlineChatResolveForFileParams,
  InlineChatSubscribeParams,
  InlineChatUnsubscribeParams
} from '../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { callRuntimeRpc } from '../rpc/calls/runtime-rpc-call'
import {
  isInlineChatMethodUnavailableError,
  openInlineChatEventStream,
  type InlineChatSubscribeOptions,
  type InlineChatSubscriptionHandle,
  type InlineChatSubscriptionHandlers
} from './inline-chat-event-stream'
import {
  normalizeInlineChatWorktreeSelector,
  requireInlineChatRpcTarget,
  resolveInlineChatRpcTarget,
  type InlineChatRpcCallOptions,
  type InlineChatRpcHostTarget
} from './inline-chat-rpc-target'

export type InlineChatResolveForFileRequest = z.input<typeof InlineChatResolveForFileParams>
export type InlineChatCreateRequest = z.input<typeof InlineChatCreateParams>
export type InlineChatForkRequest = z.input<typeof InlineChatForkParams>
export type InlineChatBranchInWorkspaceRequest = z.input<typeof InlineChatBranchInWorkspaceParams>
export type InlineChatReanchorRequest = z.input<typeof InlineChatReanchorParams>
export type InlineChatRenameThreadRequest = z.input<typeof InlineChatRenameThreadParams>
export type InlineChatDeleteThreadRequest = z.input<typeof InlineChatDeleteThreadParams>
export type InlineChatDeleteAnchorRequest = z.input<typeof InlineChatDeleteAnchorParams>
export type InlineChatSubscribeRequest = z.input<typeof InlineChatSubscribeParams>
export type InlineChatUnsubscribeRequest = z.input<typeof InlineChatUnsubscribeParams>

export type {
  InlineChatRpcCallOptions,
  InlineChatRpcHostTarget,
  InlineChatSubscribeOptions,
  InlineChatSubscriptionHandle,
  InlineChatSubscriptionHandlers
}

const CAPABILITIES_TIMEOUT_MS = 10_000
const RESOLVE_TIMEOUT_MS = 30_000
const MUTATION_TIMEOUT_MS = 60_000
const SHORT_MUTATION_TIMEOUT_MS = 30_000

function buildRpcOptions(
  defaultTimeoutMs: number,
  options?: InlineChatRpcCallOptions
): InlineChatRpcCallOptions {
  return {
    timeoutMs: options?.timeoutMs ?? defaultTimeoutMs,
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.background !== undefined ? { background: options.background } : {}),
    ...(options?.wake !== undefined ? { wake: options.wake } : {})
  }
}

export async function getInlineChatCapabilities(
  hostId?: InlineChatRpcHostTarget,
  options?: InlineChatRpcCallOptions
): Promise<InlineChatCapabilities> {
  const target = resolveInlineChatRpcTarget(hostId)
  if (!target) {
    return { supported: false }
  }
  try {
    return await callRuntimeRpc<InlineChatCapabilities>(
      target,
      'inlineChat.capabilities',
      {},
      buildRpcOptions(CAPABILITIES_TIMEOUT_MS, options)
    )
  } catch (error) {
    if (isInlineChatMethodUnavailableError(error)) {
      return { supported: false }
    }
    throw error
  }
}

export function resolveInlineChatsForFile(
  params: InlineChatResolveForFileRequest,
  hostId?: InlineChatRpcHostTarget,
  options?: InlineChatRpcCallOptions
): Promise<ResolveInlineChatsForFileResult> {
  const target = requireInlineChatRpcTarget(hostId)
  return callRuntimeRpc<ResolveInlineChatsForFileResult>(
    target,
    'inlineChat.resolveForFile',
    {
      ...params,
      worktree: normalizeInlineChatWorktreeSelector(params.worktree)
    },
    buildRpcOptions(RESOLVE_TIMEOUT_MS, options)
  )
}

export function createInlineChat(
  params: InlineChatCreateRequest,
  hostId?: InlineChatRpcHostTarget,
  options?: InlineChatRpcCallOptions
): Promise<InlineChatCreateResult> {
  const target = requireInlineChatRpcTarget(hostId)
  return callRuntimeRpc<InlineChatCreateResult>(
    target,
    'inlineChat.create',
    {
      ...params,
      worktree: normalizeInlineChatWorktreeSelector(params.worktree)
    },
    buildRpcOptions(MUTATION_TIMEOUT_MS, options)
  )
}

export function forkInlineChat(
  params: InlineChatForkRequest,
  hostId?: InlineChatRpcHostTarget,
  options?: InlineChatRpcCallOptions
): Promise<InlineChatForkResult> {
  const target = requireInlineChatRpcTarget(hostId)
  return callRuntimeRpc<InlineChatForkResult>(
    target,
    'inlineChat.fork',
    {
      ...params,
      worktree: normalizeInlineChatWorktreeSelector(params.worktree)
    },
    buildRpcOptions(MUTATION_TIMEOUT_MS, options)
  )
}

export function branchInlineChatInWorkspace(
  params: InlineChatBranchInWorkspaceRequest,
  hostId?: InlineChatRpcHostTarget,
  options?: InlineChatRpcCallOptions
): Promise<InlineChatForkResult> {
  const target = requireInlineChatRpcTarget(hostId)
  return callRuntimeRpc<InlineChatForkResult>(
    target,
    'inlineChat.branchInWorkspace',
    {
      ...params,
      worktree: normalizeInlineChatWorktreeSelector(params.worktree)
    },
    buildRpcOptions(MUTATION_TIMEOUT_MS, options)
  )
}

export function reanchorInlineChat(
  params: InlineChatReanchorRequest,
  hostId?: InlineChatRpcHostTarget,
  options?: InlineChatRpcCallOptions
): Promise<InlineChatReanchorResult> {
  const target = requireInlineChatRpcTarget(hostId)
  return callRuntimeRpc<InlineChatReanchorResult>(
    target,
    'inlineChat.reanchor',
    {
      ...params,
      worktree: normalizeInlineChatWorktreeSelector(params.worktree)
    },
    buildRpcOptions(SHORT_MUTATION_TIMEOUT_MS, options)
  )
}

export function renameInlineChatThread(
  params: InlineChatRenameThreadRequest,
  hostId?: InlineChatRpcHostTarget,
  options?: InlineChatRpcCallOptions
): Promise<{ thread: ResolvedInlineChatThread }> {
  const target = requireInlineChatRpcTarget(hostId)
  return callRuntimeRpc<{ thread: ResolvedInlineChatThread }>(
    target,
    'inlineChat.renameThread',
    params,
    buildRpcOptions(SHORT_MUTATION_TIMEOUT_MS, options)
  )
}

export function deleteInlineChatThread(
  params: InlineChatDeleteThreadRequest,
  hostId?: InlineChatRpcHostTarget,
  options?: InlineChatRpcCallOptions
): Promise<InlineChatDeleteResult> {
  const target = requireInlineChatRpcTarget(hostId)
  return callRuntimeRpc<InlineChatDeleteResult>(
    target,
    'inlineChat.deleteThread',
    params,
    buildRpcOptions(SHORT_MUTATION_TIMEOUT_MS, options)
  )
}

export function deleteInlineChatAnchor(
  params: InlineChatDeleteAnchorRequest,
  hostId?: InlineChatRpcHostTarget,
  options?: InlineChatRpcCallOptions
): Promise<InlineChatDeleteResult> {
  const target = requireInlineChatRpcTarget(hostId)
  return callRuntimeRpc<InlineChatDeleteResult>(
    target,
    'inlineChat.deleteAnchor',
    params,
    buildRpcOptions(SHORT_MUTATION_TIMEOUT_MS, options)
  )
}

export function unsubscribeInlineChatEvents(
  params: InlineChatUnsubscribeRequest,
  hostId?: InlineChatRpcHostTarget,
  options?: InlineChatRpcCallOptions
): Promise<{ unsubscribed: boolean }> {
  const target = requireInlineChatRpcTarget(hostId)
  return callRuntimeRpc<{ unsubscribed: boolean }>(
    target,
    'inlineChat.unsubscribe',
    params,
    buildRpcOptions(CAPABILITIES_TIMEOUT_MS, options)
  )
}

export function subscribeInlineChatEvents(
  params: InlineChatSubscribeRequest,
  handlers: InlineChatSubscriptionHandlers,
  hostId?: InlineChatRpcHostTarget,
  options?: InlineChatSubscribeOptions
): Promise<InlineChatSubscriptionHandle> {
  const target = requireInlineChatRpcTarget(hostId)
  return openInlineChatEventStream(target, params, handlers, options)
}
