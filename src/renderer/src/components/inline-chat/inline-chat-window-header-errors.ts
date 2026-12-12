import type {
  InlineChatDeleteRefusedReason,
  InlineChatDeleteResult
} from '../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatCopy } from '@/i18n/inline-chat-copy'

const DELETE_REFUSED_REASONS = new Set<string>(['unavailable', 'group', 'home', 'workers'])

function isDeleteRefusedReasonValue(value: unknown): value is InlineChatDeleteRefusedReason {
  return typeof value === 'string' && DELETE_REFUSED_REASONS.has(value.trim().toLowerCase())
}

function isStructuredDeleteRefusalError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false
  }
  const outcome = 'outcome' in error ? error.outcome : undefined
  if (outcome === 'refused') {
    return true
  }
  const reason = 'reason' in error ? error.reason : undefined
  return isDeleteRefusedReasonValue(reason)
}

function isDeleteRefusalMessage(message: string): boolean {
  const normalized = message.trim().toLowerCase()
  if (DELETE_REFUSED_REASONS.has(normalized)) {
    return true
  }
  if (normalized.includes('active turn')) {
    return true
  }
  return normalized.includes('delete') && normalized.includes('refused')
}

export function isInlineChatDeleteRefusedResult(
  result: InlineChatDeleteResult | void
): result is Extract<InlineChatDeleteResult, { outcome: 'refused' }> {
  return result !== undefined && result.outcome === 'refused'
}

export function extractInlineChatActionError(error: unknown): string | null {
  if (error instanceof Error) {
    const trimmed = error.message.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof error === 'string') {
    const trimmed = error.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  return null
}

export function formatInlineChatDeleteError(error: unknown, copy: InlineChatCopy): string {
  if (isStructuredDeleteRefusalError(error)) {
    return copy.deleteRefused
  }
  const message = extractInlineChatActionError(error)
  if (message === null || isDeleteRefusalMessage(message)) {
    return copy.deleteRefused
  }
  return message
}
