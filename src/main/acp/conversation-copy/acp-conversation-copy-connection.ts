import { waitForPromiseWithSignal } from '../../../shared/concurrency/abort-signal-reason'
import { acpClientInfo } from '../launch/acp-client-info'
import {
  acpReleaseWithChild,
  sharedAcpLaunchAccountKey
} from '../launch/acp-structured-launch-preparation'
import {
  acpProcessEnvironment,
  type AcpStructuredLaunch
} from '../launch/acp-structured-launch-resolution'
import type { AcpStructuredConnection } from '../process/acp-structured-connection'
import type { AcpStructuredSessionAdapterDeps } from '../session/acp-structured-session-adapter-deps'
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
    sharedServers?: AcpSharedServerPool
  }
): Promise<AcpStructuredConnection> {
  const clientInfo = acpClientInfo(launch.spec)
  if (!input.sharedServers) {
    return acpReleaseWithChild(deps.connect, launch.release)(
      {
        command: launch.command,
        args: launch.args,
        cwd: input.processCwd,
        env: launch.env,
        envToDelete: launch.envToDelete
      },
      { clientInfo }
    )
  }
  const { spec } = launch
  const preparedAccount = spec.account.prepare
    ? await waitForPromiseWithSignal(
        spec.account.prepare(
          launch.env,
          launch.antigravityChatAuth,
          () => input.signal.throwIfAborted(),
          'chat',
          launch.envToDelete
        ),
        input.signal
      )
    : undefined
  const prepared = preparedAccount ? { ...launch, preparedAccount } : launch
  const accountKey = sharedAcpLaunchAccountKey(prepared)
  const readDirectLoginRevision =
    accountKey === '' ? spec.launchAccount?.directLoginRevision : undefined
  const authSignature = prepared.antigravityChatAuth
    ? JSON.stringify(prepared.antigravityChatAuth)
    : undefined
  const stripArgs = typeof spec.sharedServer === 'object' ? spec.sharedServer.stripArgs : undefined
  const opened = await input.sharedServers.open({
    launch: {
      command: prepared.command,
      args: prepared.args,
      cwd: input.processCwd,
      ...acpProcessEnvironment(prepared)
    },
    prefixArgs: prepared.prefixArgs,
    stripArgs,
    options: { clientInfo },
    version: input.version,
    accountKey,
    authSignature,
    ...(readDirectLoginRevision ? { loginRevision: readDirectLoginRevision } : {}),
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
        ...(accountKey === undefined ? {} : { key: accountKey })
      })
  })
  if (prepared.release) {
    const releaseFiles = prepared.release
    opened.onExit(() => void releaseFiles().catch(() => undefined))
  }
  return opened
}
