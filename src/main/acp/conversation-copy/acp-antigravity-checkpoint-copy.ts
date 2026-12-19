// Mid-conversation checkpoint fork for Antigravity: offline WAL truncation + warm ACP cold-load check.

import {
  AntigravityForkBoundaryError,
  AntigravityForkBusyError,
  AntigravitySchemaUnsupportedError,
  AntigravityUnsafeStorePathError
} from '../../antigravity/antigravity-checkpoint-fork-contract'
import { AgentConversationCopyError } from '../../native-chat/conversation-adoption/agent-conversation-copy-error'
import type { StructuredAgentSessionConversationCopyInput } from '../../native-chat/agent-session-wire/providers/structured-agent-session-conversation-copy-input'
import {
  isAcpCheckpointForkUnsupported,
  observeAcpCheckpointForkUnsupported,
  observeAcpForkSupport
} from '../capabilities/acp-fork-support'
import type { AcpStructuredLaunch } from '../launch/acp-structured-launch-resolution'
import type { AcpStructuredConnection } from '../process/acp-structured-connection'
import { acpSessionAuthOptions } from '../protocol/acp-session-setup'
import type { AcpStructuredSessionAdapterDeps } from '../session/acp-structured-session-adapter-deps'
import { AcpRpcError } from '../transport/acp-errors'

const SCHEMA_UNSUPPORTED_MESSAGE =
  "Antigravity's conversation database format is not supported for mid-conversation forks in this version. You can still fork from the latest response."

export async function authenticateAcpCopyConnection(
  connection: AcpStructuredConnection,
  launch: AcpStructuredLaunch,
  requiredCapability?: 'fork' | 'resume'
) {
  const initialized = await connection.initialize()
  observeAcpForkSupport(launch.spec.agent, initialized)
  if (
    requiredCapability &&
    initialized.agentCapabilities?.sessionCapabilities?.[requiredCapability] == null
  ) {
    throw new AcpRpcError(-32601, `session/${requiredCapability} is not advertised`)
  }
  const auth = acpSessionAuthOptions(
    launch.spec,
    initialized,
    launch.env,
    launch.antigravityChatAuth
  )
  if (auth.authenticateBeforeSession && auth.authMethodId) {
    const advertised = initialized.authMethods?.some((method) => method.id === auth.authMethodId)
    if (!advertised) {
      if (initialized.authMethods && auth.authMethodUnavailableMessage) {
        throw new AcpRpcError(-32602, auth.authMethodUnavailableMessage)
      }
    } else {
      await connection.authenticate(auth.authMethodId)
    }
  }
  return initialized
}

export async function copyAntigravityAtCheckpoint(input: {
  deps: Pick<AcpStructuredSessionAdapterDeps, 'logger'>
  connection: AcpStructuredConnection
  launch: AcpStructuredLaunch
  /** Extra CLI args (e.g. isolated copy slot `--gemini-dir`/`--app-data-dir`) appended for the copy child. */
  copySlotArgs?: readonly string[]
  providerSessionId: string
  checkpoint: NonNullable<StructuredAgentSessionConversationCopyInput['checkpoint']>
  signal: AbortSignal
  /** Returns false if the caller's teardown already ran; in that case clean up immediately. */
  onForkCreated: (created: { appDataDir: string; sessionId: string }) => boolean
}): Promise<string> {
  if (isAcpCheckpointForkUnsupported('antigravity')) {
    throw new AgentConversationCopyError(SCHEMA_UNSUPPORTED_MESSAGE)
  }
  // Verify session/resume and authenticate before cloning so version tracking is populated
  // and auth/capability failures do zero filesystem work.
  await authenticateAcpCopyConnection(input.connection, input.launch, 'resume')
  input.signal.throwIfAborted()

  const [
    { cleanupAntigravityForkFiles, forkAntigravityAtCheckpoint },
    { resolveAntigravityAppDataDirForLaunch },
    { resolveAntigravityForkStepIndex }
  ] = await Promise.all([
    import('../../antigravity/antigravity-checkpoint-fork-client'),
    import('../../antigravity/antigravity-conversation-store-paths'),
    import('../../antigravity/antigravity-fork-step-resolver')
  ])
  input.signal.throwIfAborted()

  const effectiveLaunch = input.copySlotArgs
    ? { ...input.launch, args: [...input.launch.args, ...input.copySlotArgs] }
    : input.launch
  const appDataDir = resolveAntigravityAppDataDirForLaunch(effectiveLaunch)
  const resolved = await resolveAntigravityForkStepIndex({
    appDataDir,
    sourceSessionId: input.providerSessionId,
    selectedItemId: input.checkpoint.selectedItemId,
    turnEndItemId: input.checkpoint.antigravityTurnEndItemId,
    antigravityStepIndex: input.checkpoint.antigravityStepIndex,
    antigravityTurnFingerprint: input.checkpoint.antigravityTurnFingerprint
  })
  if (!resolved.ok) {
    throw new AgentConversationCopyError(
      `Antigravity could not locate this message for forking: ${resolved.reason}`
    )
  }

  let newSessionId: string
  try {
    const forked = await forkAntigravityAtCheckpoint({
      appDataDir,
      sourceSessionId: input.providerSessionId,
      cutStepIdx: resolved.stepIndex
    })
    newSessionId = forked.newSessionId
  } catch (error) {
    if (error instanceof AntigravitySchemaUnsupportedError) {
      observeAcpCheckpointForkUnsupported('antigravity')
      input.deps.logger?.warn(
        'Antigravity conversation schema unsupported for checkpoint fork; downgrading to tip-only forks',
        {
          scope: 'acp-conversation-copy',
          providerSessionId: input.providerSessionId,
          cutStepIdx: resolved.stepIndex,
          error
        }
      )
      throw new AgentConversationCopyError(SCHEMA_UNSUPPORTED_MESSAGE, { cause: error })
    }
    if (
      error instanceof AntigravityForkBoundaryError ||
      error instanceof AntigravityForkBusyError ||
      error instanceof AntigravityUnsafeStorePathError
    ) {
      throw new AgentConversationCopyError(error.message, { cause: error })
    }
    throw error
  }

  if (!input.onForkCreated({ appDataDir, sessionId: newSessionId })) {
    // Caller already exited on abort while the worker was running; clean up immediately.
    await cleanupAntigravityForkFiles(appDataDir, newSessionId).catch(() => undefined)
    input.signal.throwIfAborted()
  }
  input.signal.throwIfAborted()
  await input.connection.resumeSession(newSessionId, input.launch.cwd)
  return newSessionId
}

export async function forkAdvertisedAcpSession(
  connection: AcpStructuredConnection,
  launch: AcpStructuredLaunch,
  sessionId: string,
  cwd: string
): Promise<string> {
  await authenticateAcpCopyConnection(connection, launch, 'fork')
  return connection.forkSession(sessionId, cwd)
}

export function createAntigravityCopyRollback() {
  let pending: { appDataDir: string; sessionId: string } | null = null
  let teardownStarted = false
  return {
    hasPending: () => pending !== null,
    clear: () => {
      pending = null
    },
    markTeardownStarted: () => {
      teardownStarted = true
    },
    register: (created: { appDataDir: string; sessionId: string }): boolean => {
      if (teardownStarted) {
        return false
      }
      pending = created
      return true
    },
    run: async (): Promise<void> => {
      const target = pending
      pending = null
      if (!target) {
        return
      }
      const { cleanupAntigravityForkFiles } =
        await import('../../antigravity/antigravity-checkpoint-fork-client')
      await cleanupAntigravityForkFiles(target.appDataDir, target.sessionId).catch(() => undefined)
    }
  }
}
