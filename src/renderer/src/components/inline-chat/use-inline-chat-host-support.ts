import { useCallback, useEffect, useState } from 'react'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { InlineChatCapabilities } from '../../../../shared/inline-chat/inline-chat-types'
import { useAppStore } from '@/store/index'

export function useInlineChatHostSupport(
  hostId: ExecutionHostId,
  enabled: boolean
): {
  readonly capabilities: InlineChatCapabilities | undefined
  readonly supported: boolean
  readonly canQueryHost: boolean
  readonly retryCapabilities: () => void
} {
  const [probedUnsupportedHostId, setProbedUnsupportedHostId] = useState<string | null>(null)
  const capabilities = useAppStore((s) => s.inlineChatCapabilitiesByHost[hostId])
  const loadInlineChatCapabilities = useAppStore((s) => s.loadInlineChatCapabilities)

  useEffect(() => {
    if (!enabled || capabilities !== undefined) {
      return undefined
    }
    let cancelled = false
    void loadInlineChatCapabilities(hostId)
      .then((result) => {
        if (!cancelled && !result.supported) {
          setProbedUnsupportedHostId(hostId)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProbedUnsupportedHostId(hostId)
        }
      })
    return () => {
      cancelled = true
    }
  }, [capabilities, enabled, hostId, loadInlineChatCapabilities])

  const retryCapabilities = useCallback(() => {
    if (capabilities === undefined) {
      setProbedUnsupportedHostId(null)
      void loadInlineChatCapabilities(hostId, { force: true })
    }
  }, [capabilities, hostId, loadInlineChatCapabilities])

  const supported =
    capabilities?.supported !== false &&
    !(capabilities === undefined && probedUnsupportedHostId === hostId)

  return {
    capabilities,
    supported,
    canQueryHost: enabled && capabilities?.supported === true,
    retryCapabilities
  }
}
