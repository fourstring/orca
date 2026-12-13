import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { resolveInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import {
  getRuntimeEnvironmentRegistration,
  onRuntimeEnvironmentRevisionsPublished,
  resolveContinuedRuntimeEnvironmentRevision,
  type RuntimeEnvironmentRegistration
} from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import type { InlineChatDrawerControllerParams } from './inline-chat-drawer-types'

export function useInlineChatProjectionPairing(
  hostId: InlineChatDrawerControllerParams['hostId'],
  fileId: string | null | undefined
): number | null | undefined {
  const target = resolveInlineChatRpcTarget(hostId)
  const environmentId = target?.kind === 'environment' ? target.environmentId : null
  const initial = useRef<{
    environmentId: string
    fileId: string
    registration: RuntimeEnvironmentRegistration
  } | null>(null)
  const registration = useSyncExternalStore(onRuntimeEnvironmentRevisionsPublished, () => {
    if (!environmentId || !fileId) {
      return undefined
    }
    const current = getRuntimeEnvironmentRegistration(environmentId)
    const before = initial.current
    if (
      !current ||
      before?.environmentId !== environmentId ||
      before.fileId !== fileId ||
      before.registration === current
    ) {
      return current
    }
    const from = before.registration.revision
    return from !== current.revision &&
      resolveContinuedRuntimeEnvironmentRevision(environmentId, from) === current.revision
      ? current
      : undefined
  })
  useLayoutEffect(() => {
    if (registration && environmentId && fileId) {
      initial.current = { environmentId, fileId, registration }
    }
  }, [environmentId, fileId, registration])
  return environmentId ? (registration?.revision ?? null) : undefined
}
