import type {
  InlineChatDeleteRefusedReason,
  InlineChatDeleteResult
} from '../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatCopy } from '@/i18n/inline-chat-copy'

const DELETE_REFUSED_REASONS = new Set<InlineChatDeleteRefusedReason>([
  'unavailable',
  'group',
  'home',
  'workers'
])

function isDeleteRefusalMessage(message: string): boolean {
  const normalized = message.trim().toLowerCase()
  for (const reason of DELETE_REFUSED_REASONS) {
    if (normalized === reason) {
      return true
    }
  }
  return normalized.includes('refused') || normalized.includes('active turn')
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
  const message = extractInlineChatActionError(error)
  if (message === null || isDeleteRefusalMessage(message)) {
    return copy.deleteRefused
  }
  return message
}
