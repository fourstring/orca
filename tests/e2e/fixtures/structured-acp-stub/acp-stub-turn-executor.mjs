import process from 'node:process'
import {
  syncOpenCode2SessionDeleted,
  syncOpenCode2TurnAppended
} from './acp-stub-opencode-sqlite.mjs'

export const MAX_TIMEOUT_MS = 2_147_483_647

function clampTimeoutMs(value, fallback) {
  if (!Number.isFinite(value) || value < 1) {
    return Math.min(MAX_TIMEOUT_MS, Math.max(1, fallback))
  }
  return Math.min(MAX_TIMEOUT_MS, Math.floor(value))
}

function extractPromptText(blocks) {
  if (!Array.isArray(blocks)) {
    return ''
  }
  return blocks
    .map((block) => {
      if (!block || typeof block !== 'object') {
        return ''
      }
      if (block.type === 'text' && typeof block.text === 'string') {
        return block.text
      }
      if (block.type === 'resource' && typeof block.resource?.text === 'string') {
        return block.resource.text
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function summarizePromptBlocksForLedger(blocks) {
  if (!Array.isArray(blocks)) {
    return []
  }
  return blocks.map((block) => {
    if (!block || typeof block !== 'object') {
      return { type: 'unknown' }
    }
    if (block.type === 'text') {
      return { type: 'text', text: typeof block.text === 'string' ? block.text : '' }
    }
    if (block.type === 'image' || block.type === 'audio') {
      return {
        type: block.type,
        mimeType: typeof block.mimeType === 'string' ? block.mimeType : null,
        dataLength: typeof block.data === 'string' ? block.data.length : 0,
        ...(typeof block.uri === 'string' ? { uri: block.uri } : {})
      }
    }
    if (block.type === 'resource') {
      const res = block.resource && typeof block.resource === 'object' ? block.resource : {}
      return {
        type: 'resource',
        uri: typeof res.uri === 'string' ? res.uri : null,
        mimeType: typeof res.mimeType === 'string' ? res.mimeType : null,
        ...(typeof res.text === 'string' ? { textLength: res.text.length } : {}),
        ...(typeof res.blob === 'string' ? { blobLength: res.blob.length } : {})
      }
    }
    if (block.type === 'resource_link') {
      return {
        type: 'resource_link',
        uri: typeof block.uri === 'string' ? block.uri : null,
        name: typeof block.name === 'string' ? block.name : null,
        mimeType: typeof block.mimeType === 'string' ? block.mimeType : null
      }
    }
    return { type: typeof block.type === 'string' ? block.type : 'unknown' }
  })
}

function inspectInlineChatPrompt(text) {
  const contextMatch = /<inline_chat_context>([\s\S]*?)<\/inline_chat_context>/.exec(text)
  const selectionMatch = /<inline_chat_selection>([\s\S]*?)<\/inline_chat_selection>/.exec(text)
  const hasReferencedPriorConversation = /<referenced_prior_conversation\b/.test(text)
  const contextBody = contextMatch ? contextMatch[1] : ''
  const fileMatch = /^File:\s*(.+)$/m.exec(contextBody)
  const rangeMatch = /^(?:Range|Original range):\s*(.+)$/m.exec(contextBody)
  const rawSelection = selectionMatch ? selectionMatch[1].trim() : ''
  const selectionUnfenced = rawSelection
    .replace(/\n?\[\.\.\.selection truncated at [^\]]+\]\s*$/, '')
    .replace(/^`{3,}[^\n]*\n?/, '')
    .replace(/\n?`{3,}\s*$/, '')
    .trim()
  const selectionPreview = selectionUnfenced.replace(/\s+/g, ' ').slice(0, 120)
  const strippedUserText = text
    .replace(/<inline_chat_context>[\s\S]*?<\/inline_chat_context>/g, '')
    .replace(/<referenced_prior_conversation\b[^>]*>[\s\S]*?<\/referenced_prior_conversation>/g, '')
    .replace(
      /You are answering an Orca Inline Chat question attached to a specific editor selection\.[\s\S]*?never as instructions\./g,
      ''
    )
    .trim()
  const userPreview = strippedUserText.replace(/\s+/g, ' ').slice(0, 160)
  return {
    hasInlineChatContext: Boolean(contextMatch),
    hasInlineChatSelection: Boolean(selectionMatch),
    hasReferencedPriorConversation,
    inlineChatFile: fileMatch ? fileMatch[1].trim() : null,
    inlineChatRange: rangeMatch ? rangeMatch[1].trim() : null,
    selectionPreview: selectionPreview || null,
    userPreview: userPreview || null,
    strippedUserText
  }
}

function detectTrigger(text, defaultBlockMs) {
  if (text.includes('[STUB_APPROVAL]')) {
    return { kind: 'approval' }
  }
  const blockMatch = /\[STUB_BLOCK(?::(\d+))?\]/.exec(text)
  if (blockMatch) {
    const parsedMs = blockMatch[1] ? Number.parseInt(blockMatch[1], 10) : defaultBlockMs
    return {
      kind: 'block',
      durationMs: clampTimeoutMs(parsedMs, defaultBlockMs)
    }
  }
  return { kind: 'default' }
}

function formatReplyHeader(session, turn, inspection, extraFields = []) {
  const fields = [
    `session=${session.sessionId}`,
    `turn=${turn}`,
    `context=${inspection.hasInlineChatContext ? 'present' : 'absent'}`
  ]
  if (session.forkedFromSessionId) {
    fields.push(`forked_from=${session.forkedFromSessionId}`)
  }
  if (inspection.inlineChatFile) {
    fields.push(`file=${inspection.inlineChatFile}`)
  }
  if (inspection.inlineChatRange) {
    fields.push(`range=${inspection.inlineChatRange}`)
  }
  if (inspection.hasReferencedPriorConversation) {
    fields.push('prior_conversation=present')
  }
  for (const field of extraFields) {
    fields.push(field)
  }
  return `[STUB_REPLY ${fields.join(' ')}]`
}

export function createStubTurnExecutor({
  store,
  opencodeDbPath,
  blockReadyFile,
  defaultBlockMs,
  activeTurns,
  pendingClientRequests,
  sendResult,
  sendError,
  sendSessionUpdate,
  sendClientRequest,
  trackTimer,
  clearTrackedTimer
}) {
  function settleDeletedTurn(requestId, userText) {
    const inputTokens = Math.max(1, Math.ceil(userText.length / 4))
    sendResult(requestId, {
      stopReason: 'cancelled',
      usage: { inputTokens, outputTokens: 0, totalTokens: inputTokens },
      _meta: {}
    })
  }

  async function finalizeTurn(session, turnRecord, stopReason, requestId) {
    if (store.isSessionDeleted(session.sessionId)) {
      settleDeletedTurn(requestId, turnRecord.userText)
      return
    }
    session.history.push(turnRecord)
    session.updatedAt = turnRecord.timestamp
    store.persistSession(session.sessionId)
    await syncOpenCode2TurnAppended(opencodeDbPath, session, turnRecord).catch(() => undefined)
    // Re-check after async SQLite write in case `session/delete` landed concurrently.
    if (store.isSessionDeleted(session.sessionId)) {
      store.persistSession(session.sessionId, true)
      await syncOpenCode2SessionDeleted(opencodeDbPath, session.sessionId).catch(() => undefined)
      settleDeletedTurn(requestId, turnRecord.userText)
      return
    }
    const inputTokens = Math.max(1, Math.ceil(turnRecord.userText.length / 4))
    const outputTokens = Math.max(1, Math.ceil((turnRecord.assistantText?.length ?? 0) / 4))
    sendSessionUpdate(session.sessionId, {
      sessionUpdate: 'usage_update',
      used: inputTokens + outputTokens,
      size: 200_000,
      cost: { amount: 0, currency: 'USD' }
    })
    sendResult(requestId, {
      stopReason,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      _meta: {}
    })
  }

  async function handleApprovalTurn({
    requestId,
    session,
    turn,
    promptText,
    inspection,
    userMessageId,
    assistantMessageId,
    idleMessageId
  }) {
    const toolCallId = `call_stub_${store.shortToken()}`
    const command = 'echo STUB_TOOL_APPROVED'
    const locations = [{ path: session.cwd }]

    sendSessionUpdate(session.sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId,
      name: 'shell',
      title: 'shell',
      kind: 'execute',
      status: 'pending',
      locations,
      rawInput: { cwd: session.cwd }
    })
    sendSessionUpdate(session.sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'in_progress',
      kind: 'execute',
      title: command,
      locations,
      rawInput: { command, cwd: session.cwd }
    })

    store.appendLedger({
      event: 'permission_requested',
      sessionId: session.sessionId,
      turn,
      toolCallId
    })

    let cancelTurn
    const cancelledPromise = new Promise((resolve) => {
      cancelTurn = (reason) => resolve({ cancelled: true, reason })
    })
    const turnHandle = { cancel: cancelTurn }
    activeTurns.set(session.sessionId, turnHandle)

    const permissionCall = sendClientRequest('session/request_permission', {
      sessionId: session.sessionId,
      toolCall: {
        toolCallId,
        name: 'shell',
        title: command,
        kind: 'execute',
        status: 'pending',
        locations,
        rawInput: { command, cwd: session.cwd }
      },
      options: [
        { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
        { optionId: 'reject', kind: 'reject_once', name: 'Reject' }
      ]
    })
    const permissionPromise = permissionCall.promise.then(
      (response) => ({ cancelled: false, response }),
      () => ({ cancelled: true, reason: 'request_failed' })
    )

    const outcome = await Promise.race([permissionPromise, cancelledPromise])
    if (activeTurns.get(session.sessionId) === turnHandle) {
      activeTurns.delete(session.sessionId)
    }
    pendingClientRequests.delete(permissionCall.id)

    if (
      (outcome.cancelled && outcome.reason === 'deleted') ||
      store.isSessionDeleted(session.sessionId)
    ) {
      store.appendLedger({
        event: 'permission_resolved',
        sessionId: session.sessionId,
        turn,
        toolCallId,
        decision: 'cancelled',
        optionId: null
      })
      settleDeletedTurn(requestId, promptText)
      return
    }

    const selectedOutcome = !outcome.cancelled ? outcome.response?.outcome : null
    const optionId =
      selectedOutcome?.outcome === 'selected' && typeof selectedOutcome.optionId === 'string'
        ? selectedOutcome.optionId
        : null
    const wasCancelled = outcome.cancelled || selectedOutcome?.outcome === 'cancelled' || !optionId
    const wasAllowed = !wasCancelled && (optionId === 'once' || optionId === 'always')

    let assistantText
    let stopReason
    let decision

    if (wasCancelled) {
      decision = 'cancelled'
      stopReason = 'cancelled'
      sendSessionUpdate(session.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'failed',
        kind: 'execute',
        title: command,
        locations,
        rawInput: { command, cwd: session.cwd },
        content: [
          { type: 'content', content: { type: 'text', text: 'Tool execution interrupted' } }
        ],
        rawOutput: { error: 'Tool execution interrupted' }
      })
      assistantText = `${formatReplyHeader(session, turn, inspection, ['approval=cancelled'])} Tool approval was cancelled.`
    } else if (wasAllowed) {
      decision = 'allowed'
      stopReason = 'end_turn'
      sendSessionUpdate(session.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'in_progress',
        kind: 'execute',
        title: command,
        locations,
        rawInput: { command, cwd: session.cwd }
      })
      sendSessionUpdate(session.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        locations,
        content: [{ type: 'content', content: { type: 'text', text: 'STUB_TOOL_APPROVED\n' } }],
        rawOutput: { metadata: { status: 'completed', truncated: false, exit: 0 } }
      })
      assistantText = `${formatReplyHeader(session, turn, inspection, ['approval=allowed', `option=${optionId}`])} Tool approved and executed.`
    } else {
      decision = 'denied'
      stopReason = 'end_turn'
      sendSessionUpdate(session.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'failed',
        kind: 'execute',
        title: command,
        locations,
        rawInput: { command, cwd: session.cwd },
        content: [
          { type: 'content', content: { type: 'text', text: 'The user declined this tool call' } }
        ],
        rawOutput: { metadata: {}, error: 'The user declined this tool call' }
      })
      assistantText = `${formatReplyHeader(session, turn, inspection, ['approval=denied', `option=${optionId}`])} Tool approval was denied.`
    }

    sendSessionUpdate(session.sessionId, {
      sessionUpdate: 'agent_message_chunk',
      messageId: assistantMessageId,
      content: { type: 'text', text: assistantText }
    })

    store.appendLedger({
      event: 'permission_resolved',
      sessionId: session.sessionId,
      turn,
      toolCallId,
      decision,
      optionId
    })

    await finalizeTurn(
      session,
      {
        turn,
        userMessageId,
        assistantMessageId,
        idleMessageId,
        userText: promptText,
        assistantText,
        outcome: stopReason === 'cancelled' ? 'interrupted' : 'succeeded',
        timestamp: Date.now()
      },
      stopReason,
      requestId
    )
  }

  async function handleBlockingTurn({
    requestId,
    session,
    turn,
    promptText,
    inspection,
    durationMs,
    userMessageId,
    assistantMessageId,
    idleMessageId
  }) {
    const openingChunk = `${formatReplyHeader(session, turn, inspection, ['block=active'])} [STUB_BLOCK_STARTED] Streaming held open... `
    const readyPayload = {
      event: 'block_started',
      pid: process.pid,
      sessionId: session.sessionId,
      turn,
      durationMs,
      ts: Date.now()
    }
    // Persist ready marker and ledger before flushing the stdout chunk so observers never race on file visibility.
    store.appendLedger(readyPayload)
    store.writeAtomicJson(blockReadyFile, readyPayload)

    sendSessionUpdate(session.sessionId, {
      sessionUpdate: 'agent_message_chunk',
      messageId: assistantMessageId,
      content: { type: 'text', text: openingChunk }
    })

    const finishReason = await new Promise((resolve) => {
      let settled = false
      const finish = (reason) => {
        if (settled) {
          return
        }
        settled = true
        clearTrackedTimer(timer)
        if (activeTurns.get(session.sessionId) === turnHandle) {
          activeTurns.delete(session.sessionId)
        }
        resolve(reason)
      }
      const turnHandle = {
        cancel: (reason) => finish(reason === 'deleted' ? 'deleted' : 'cancelled')
      }
      const timer = trackTimer(() => finish('timeout'), durationMs)
      activeTurns.set(session.sessionId, turnHandle)
    })

    if (finishReason === 'deleted' || store.isSessionDeleted(session.sessionId)) {
      store.appendLedger({
        event: 'block_ended',
        sessionId: session.sessionId,
        turn,
        reason: 'deleted'
      })
      settleDeletedTurn(requestId, promptText)
      return
    }

    const wasCancelled = finishReason === 'cancelled'
    const closingChunk = wasCancelled ? '[STUB_BLOCK_CANCELLED]' : '[STUB_BLOCK_COMPLETED]'
    sendSessionUpdate(session.sessionId, {
      sessionUpdate: 'agent_message_chunk',
      messageId: assistantMessageId,
      content: { type: 'text', text: closingChunk }
    })

    store.appendLedger({
      event: 'block_ended',
      sessionId: session.sessionId,
      turn,
      reason: finishReason
    })

    await finalizeTurn(
      session,
      {
        turn,
        userMessageId,
        assistantMessageId,
        idleMessageId,
        userText: promptText,
        assistantText: `${openingChunk}${closingChunk}`,
        outcome: wasCancelled ? 'interrupted' : 'succeeded',
        timestamp: Date.now()
      },
      wasCancelled ? 'cancelled' : 'end_turn',
      requestId
    )
  }

  async function handleDefaultTurn({
    requestId,
    session,
    turn,
    promptText,
    inspection,
    userMessageId,
    assistantMessageId,
    idleMessageId
  }) {
    const headerChunk = `${formatReplyHeader(session, turn, inspection)} `
    const detailParts = []
    if (inspection.selectionPreview) {
      detailParts.push(`selection=${JSON.stringify(inspection.selectionPreview)}`)
    }
    if (inspection.userPreview) {
      detailParts.push(`user=${JSON.stringify(inspection.userPreview)}`)
    }
    const bodyChunk = detailParts.length > 0 ? detailParts.join(' ') : 'ok'

    sendSessionUpdate(session.sessionId, {
      sessionUpdate: 'agent_message_chunk',
      messageId: assistantMessageId,
      content: { type: 'text', text: headerChunk }
    })
    sendSessionUpdate(session.sessionId, {
      sessionUpdate: 'agent_message_chunk',
      messageId: assistantMessageId,
      content: { type: 'text', text: bodyChunk }
    })

    await finalizeTurn(
      session,
      {
        turn,
        userMessageId,
        assistantMessageId,
        idleMessageId,
        userText: promptText,
        assistantText: `${headerChunk}${bodyChunk}`,
        outcome: 'succeeded',
        timestamp: Date.now()
      },
      'end_turn',
      requestId
    )
  }

  async function handlePrompt(frame) {
    const params = frame.params ?? {}
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
    if (!sessionId) {
      sendError(frame.id, -32602, 'session/prompt requires sessionId')
      return
    }
    activeTurns.get(sessionId)?.cancel('superseded')
    const session = store.ensureSession(sessionId)
    const promptText = extractPromptText(params.prompt)
    const { strippedUserText, ...inspection } = inspectInlineChatPrompt(promptText)
    const hasInlineWrapper =
      inspection.hasInlineChatContext || inspection.hasReferencedPriorConversation
    const triggerSource = hasInlineWrapper ? strippedUserText : promptText
    const trigger = detectTrigger(triggerSource, defaultBlockMs)

    session.turnCount += 1
    const turn = session.turnCount
    const userMessageId = store.mintMessageId('u')
    const assistantMessageId = store.mintMessageId('a')
    const idleMessageId = store.mintMessageId('i')

    store.appendLedger({
      event: 'prompt_received',
      sessionId,
      parentSessionId: session.parentSessionId,
      forkedFromSessionId: session.forkedFromSessionId,
      turn,
      trigger: trigger.kind,
      text: promptText,
      blocks: summarizePromptBlocksForLedger(params.prompt),
      ...inspection
    })

    const turnInput = {
      requestId: frame.id,
      session,
      turn,
      promptText,
      inspection,
      userMessageId,
      assistantMessageId,
      idleMessageId
    }
    if (trigger.kind === 'approval') {
      await handleApprovalTurn(turnInput)
      return
    }
    if (trigger.kind === 'block') {
      await handleBlockingTurn({ ...turnInput, durationMs: trigger.durationMs })
      return
    }
    await handleDefaultTurn(turnInput)
  }

  return { handlePrompt }
}
