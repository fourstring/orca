import {
  InlineChatBranchInWorkspaceParams,
  InlineChatCapabilitiesParams,
  InlineChatCreateParams,
  InlineChatDeleteAnchorParams,
  InlineChatDeleteThreadParams,
  InlineChatForkParams,
  InlineChatReanchorParams,
  InlineChatRenameThreadParams,
  InlineChatResolveForFileParams,
  InlineChatSubscribeParams,
  InlineChatUnsubscribeParams
} from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import {
  getInlineChatService,
  peekInlineChatService
} from '../../../../inline-chat/inline-chat-service-registry'
import { isSqliteAvailable } from '../../../../sqlite/sqlite-availability'
import { defineMethod, defineStreamingMethod } from '../../core'
import {
  requireStructuredAgentAudience,
  requireStructuredCapability,
  structuredCallerFor
} from '../structured-sessions/creation/structured-agent-session-gate'
import { bindStructuredAgentSessionStream } from '../structured-sessions/subscriptions/structured-agent-session-status-stream'

let inlineChatSubscriptionSeq = 0

export const INLINE_CHAT_METHODS = [
  defineMethod({
    name: 'inlineChat.capabilities',
    permission: 'workspace',
    params: InlineChatCapabilitiesParams,
    handler: (_params, ctx) => {
      const existing = peekInlineChatService(ctx.runtime)
      if (existing) {
        return existing.capabilities()
      }
      return isSqliteAvailable()
        ? { supported: true, supportsIndexProof: true, supportsContentProof: true }
        : { supported: false, reason: 'sqlite-unavailable' as const }
    }
  }),
  defineMethod({
    name: 'inlineChat.resolveForFile',
    permission: 'workspace',
    params: InlineChatResolveForFileParams,
    handler: (params, ctx) =>
      getInlineChatService(ctx.runtime).resolveForFile(params, { signal: ctx.signal })
  }),
  defineMethod({
    name: 'inlineChat.create',
    requires: ['accounts'],
    permission: 'workspace',
    params: InlineChatCreateParams,
    handler: (params, ctx) => {
      requireStructuredAgentAudience(ctx, params.agent)
      return getInlineChatService(ctx.runtime).create(params, structuredCallerFor(ctx), {
        signal: ctx.signal
      })
    }
  }),
  defineMethod({
    name: 'inlineChat.fork',
    requires: ['accounts'],
    permission: 'workspace',
    params: InlineChatForkParams,
    handler: (params, ctx) => {
      requireStructuredCapability(ctx)
      return getInlineChatService(ctx.runtime).fork(params, structuredCallerFor(ctx), {
        signal: ctx.signal,
        assertAgentAllowed: (agent) => requireStructuredAgentAudience(ctx, agent)
      })
    }
  }),
  defineMethod({
    name: 'inlineChat.branchInWorkspace',
    requires: ['accounts'],
    permission: 'workspace',
    params: InlineChatBranchInWorkspaceParams,
    handler: (params, ctx) => {
      if (params.agent) {
        requireStructuredAgentAudience(ctx, params.agent)
      } else {
        requireStructuredCapability(ctx)
      }
      return getInlineChatService(ctx.runtime).branchInWorkspace(params, structuredCallerFor(ctx), {
        signal: ctx.signal,
        assertAgentAllowed: (agent) => requireStructuredAgentAudience(ctx, agent)
      })
    }
  }),
  defineMethod({
    name: 'inlineChat.reanchor',
    permission: 'workspace',
    params: InlineChatReanchorParams,
    handler: (params, ctx) =>
      getInlineChatService(ctx.runtime).reanchor(params, { signal: ctx.signal })
  }),
  defineMethod({
    name: 'inlineChat.renameThread',
    permission: 'workspace',
    params: InlineChatRenameThreadParams,
    handler: (params, ctx) => getInlineChatService(ctx.runtime).renameThread(params)
  }),
  defineMethod({
    name: 'inlineChat.deleteThread',
    permission: 'workspace',
    params: InlineChatDeleteThreadParams,
    handler: (params, ctx) => getInlineChatService(ctx.runtime).deleteThread(params)
  }),
  defineMethod({
    name: 'inlineChat.deleteAnchor',
    permission: 'workspace',
    params: InlineChatDeleteAnchorParams,
    handler: (params, ctx) => getInlineChatService(ctx.runtime).deleteAnchor(params)
  }),
  defineStreamingMethod({
    name: 'inlineChat.subscribe',
    permission: 'workspace',
    params: InlineChatSubscribeParams,
    handler: async (params, ctx, emit) => {
      if (ctx.signal?.aborted) {
        return
      }
      const service = getInlineChatService(ctx.runtime)
      const subscriptionId = `inline-chat-${ctx.connectionId ?? 'inproc'}-${++inlineChatSubscriptionSeq}`
      await new Promise<void>((resolve) => {
        let unsubscribe = (): void => {}
        let ended = false
        const stream = bindStructuredAgentSessionStream(ctx, subscriptionId, () => {
          unsubscribe()
          if (!ended) {
            ended = true
            try {
              emit({ type: 'end' })
            } catch {
              // The transport is already gone; teardown must remain idempotent.
            }
          }
          resolve()
        })
        if (stream.isClosed()) {
          return
        }
        unsubscribe = service.subscribe(
          (event) => {
            if (!stream.isClosed()) {
              emit(event)
            }
          },
          { repoCommonDirKeys: params.repoCommonDirKeys }
        )
        if (stream.isClosed()) {
          unsubscribe()
          return
        }
        emit({ type: 'ready', subscriptionId })
      })
    }
  }),
  defineMethod({
    name: 'inlineChat.unsubscribe',
    permission: 'workspace',
    params: InlineChatUnsubscribeParams,
    handler: (params, ctx) => {
      const expectedPrefix = `inline-chat-${ctx.connectionId ?? 'inproc'}-`
      if (params.subscriptionId.startsWith(expectedPrefix)) {
        ctx.runtime.cleanupSubscription(params.subscriptionId)
      }
      return { unsubscribed: true }
    }
  })
] as const
