import { stripInheritedOrcaIdentityEnv } from '../../../ipc/pty/host-env/inherited-orca-identity-env'
import { removeAppImageRuntimeEnv } from '../../../pty/shell-startup/appimage-terminal-env'
import {
  hostShellEnvironment,
  refreshHostAgentBaseEnvironmentAfterMiss,
  structuredAgentBaseEnvironment
} from '../../agent-session/environment/structured-agent-shell-environment'

export type ResolveLspHostEnvironmentOptions = {
  hostEnv?: NodeJS.ProcessEnv
  hostPlatform?: NodeJS.Platform
  resolveShellEnvironment?: () => Promise<NodeJS.ProcessEnv>
}

export async function resolveLspHostEnvironment(
  options: ResolveLspHostEnvironmentOptions = {}
): Promise<NodeJS.ProcessEnv> {
  if (options.hostEnv !== undefined) {
    return options.hostEnv
  }
  const platform = options.hostPlatform ?? process.platform
  const shellEnv = await (options.resolveShellEnvironment ?? hostShellEnvironment)()
  const env = stripInheritedOrcaIdentityEnv(
    structuredAgentBaseEnvironment({
      shellEnv,
      policy: { inheritAll: true, names: [] },
      platform
    }),
    platform
  )
  if (platform === 'linux') {
    removeAppImageRuntimeEnv(env)
  }
  return env
}

export function notifyLspHostBinaryMiss(
  startedAt: number,
  options: Pick<ResolveLspHostEnvironmentOptions, 'hostEnv' | 'resolveShellEnvironment'>
): void {
  if (options.hostEnv === undefined && options.resolveShellEnvironment === undefined) {
    void refreshHostAgentBaseEnvironmentAfterMiss(startedAt)
  }
}
