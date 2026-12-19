import {
  agentSessionAccountHomesEqual,
  type AgentSessionAccountHome
} from '../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import { waitForPromiseWithSignal } from '../../../shared/concurrency/abort-signal-reason'
import { AgentCliInstallationError } from '../../native-chat/agent-launch/agent-cli-installation-error'
import { acpClientInfo } from '../launch/acp-client-info'
import { acpSpawnWindowKey } from '../launch/acp-launch-gate'
import { checkAcpLaunchVersion } from '../launch/acp-launch-version'
import { acpReleaseWithChild } from '../launch/acp-structured-launch-preparation'
import {
  acpProcessEnvironment,
  type AcpStructuredLaunch
} from '../launch/acp-structured-launch-resolution'
import type { AcpStructuredConnection } from '../process/acp-structured-connection'
import type { AcpStructuredSessionAdapterDeps } from '../session/acp-structured-session-adapter-deps'
import { sharedLaunchAccountKey } from '../session/start/acp-restart-account'
import type { AcpSharedServerPool } from '../shared-server/acp-shared-server-pool'

/** Opens either a lease on the agent's shared ACP server pool or a standalone copy child. */
export async function openAcpCopyConnection(
  deps: Pick<AcpStructuredSessionAdapterDeps, 'connect' | 'logger' | 'dataDirectory'>,
  launch: AcpStructuredLaunch,
  input: {
    sessionId: string
    processCwd: string
    version: string | undefined
    signal: AbortSignal
    accountHome?: AgentSessionAccountHome
    copySlotArgs?: readonly string[]
    release?: (() => Promise<void>) | undefined
    sharedServers?: AcpSharedServerPool
  }
): Promise<AcpStructuredConnection> {
  const clientInfo = acpClientInfo(launch.spec)
  const release = input.release ?? launch.release
  // Isolated per-chat copy slots supply custom --app-data-dir args and always run in a dedicated child.
  if (!input.sharedServers || !launch.spec.sharedServer || input.copySlotArgs) {
    return acpReleaseWithChild(deps.connect, release)(
      {
        command: launch.command,
        args: input.copySlotArgs ? [...launch.args, ...input.copySlotArgs] : launch.args,
        cwd: input.processCwd,
        env: launch.env,
        envToDelete: launch.envToDelete
      },
      { clientInfo }
    )
  }
  const { spec } = launch
  try {
    const preparedAccount = spec.account.prepare
      ? await waitForPromiseWithSignal(
          spec.account.prepare(
            launch.env,
            launch.antigravityChatAuth,
            () => input.signal.throwIfAborted(),
            'chat',
            launch.envToDelete,
            {
              command: launch.command,
              prefixArgs: launch.prefixArgs,
              explicitCommand: Boolean(launch.configuredProgram)
            }
          ),
          input.signal
        )
      : undefined
    const prepared = preparedAccount ? { ...launch, preparedAccount } : launch
    const accountKey = sharedLaunchAccountKey(prepared)
    const directLoginRevision = spec.launchAccount?.directLoginRevision
    const authSignature = prepared.antigravityChatAuth
      ? JSON.stringify(prepared.antigravityChatAuth)
      : undefined
    const sharedServerConfig = typeof spec.sharedServer === 'object' ? spec.sharedServer : undefined
    const stripArgs = sharedServerConfig?.stripArgs
    const accountHome = input.accountHome ?? prepared.accountHome ?? prepared.launchedAccountHome
    const opened = await input.sharedServers.open({
      launch: {
        command: prepared.command,
        args: prepared.args,
        cwd: input.processCwd,
        ...acpProcessEnvironment(prepared)
      },
      sessionId: input.sessionId,
      credentialStoreKey: acpSpawnWindowKey(accountHome),
      prefixArgs: prepared.prefixArgs,
      stripArgs,
      resolveArgs: sharedServerConfig?.resolveArgs,
      isolatedCwd: sharedServerConfig?.isolatedCwd,
      options: { clientInfo },
      version: input.version,
      accountKey,
      authSignature,
      ...(directLoginRevision
        ? { loginRevision: () => (accountKey === '' ? directLoginRevision() : undefined) }
        : {}),
      sharedToolProvider: spec.sharedToolProcess ? spec.agent : undefined,
      privateTempDirectory: spec.privateTempDirectory,
      agent: spec.agent,
      dataDirectory: deps.dataDirectory,
      launchGate: spec.launchGate,
      clientInfo,
      signal: input.signal,
      closedBeforeSpawn: () => input.signal.throwIfAborted(),
      resolveCwd: spec.processCwd,
      logger: deps.logger,
      onServerSpawned: (server) =>
        spec.launchAccount?.spawned?.(server, {
          sessionId: input.sessionId,
          ...(server.spec.accountKey === undefined ? {} : { key: server.spec.accountKey })
        })
    })
    if (release) {
      opened.onExit(() => void release().catch(() => undefined))
    }
    return opened
  } catch (error) {
    await release?.().catch(() => undefined)
    throw error
  }
}

export class AcpCopyAccountMismatchError extends Error {
  constructor() {
    super('Select the account this chat uses before opening its copy in a CLI.')
  }
}

/** Recheck the selected account at fork boundaries. */
export async function assertCopyAccountSelected(
  { spec, dataDirectory }: Pick<AcpStructuredSessionAdapterDeps, 'spec' | 'dataDirectory'>,
  home: AgentSessionAccountHome,
  launchEnv: Record<string, string>,
  signal: AbortSignal
): Promise<void> {
  if ('kind' in home && home.kind === 'opencode') {
    const resolving = spec.account.resolve({ launchEnv, stateDirectory: dataDirectory })
    const selected = await waitForPromiseWithSignal(resolving, signal)
    if (!agentSessionAccountHomesEqual(home, selected)) {
      throw new AcpCopyAccountMismatchError()
    }
  }
}

/** The copy runs its own agent: a downgraded CLI is named, not left to fail mid-copy. */
export async function assertCopyCliVersion(
  spec: AcpStructuredSessionAdapterDeps['spec'],
  launch: Pick<AcpStructuredLaunch, 'command' | 'prefixArgs' | 'cwd' | 'env'>,
  signal: AbortSignal
): Promise<string | undefined> {
  const { command, prefixArgs, cwd, env } = launch
  const checking = checkAcpLaunchVersion(spec, { command, prefixArgs, cwd, env }, false)
  const version = await waitForPromiseWithSignal(checking, signal)
  if (version.status === 'tooOld') {
    throw AgentCliInstallationError.tooOld(spec.agent, version)
  }
  return version.version ?? undefined
}
