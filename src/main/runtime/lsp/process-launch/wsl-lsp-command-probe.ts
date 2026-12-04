import type { runProcess as runProcessFn } from '@orca/process-host'
import { windowsSystem32Binary } from '@orca/process-host/windows-system-binary'
import type { LspCommandCandidate } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { buildPosixCommandPathLookupScript } from '../../../../shared/shell/command-resolution/posix-command-path-lookup'
import { quotePosixShell } from '../../../../shared/shell/launch/shell-argument-quoting'
import {
  buildWslCapturedLoginShellCommand,
  buildWslExecArgs
} from '../../../../shared/shell/wsl/wsl-login-shell-command'

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const DEFAULT_WSL_PROBE_TIMEOUT_MS = 8_000

export type ProbedWslLspCandidate = {
  candidate: LspCommandCandidate
  resolvedBinary: string
  guestPathEnv: string
}

function buildEnvExportLines(env: Readonly<Record<string, string>> | undefined): string[] {
  if (!env) {
    return []
  }
  const lines: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (ENV_KEY_PATTERN.test(key)) {
      lines.push(`export ${key}=${quotePosixShell(value)}`)
    }
  }
  return lines
}

function buildWslMultiCandidateProbeScript(
  linuxProjectRoot: string,
  candidates: readonly LspCommandCandidate[]
): string {
  const blocks: string[] = [
    `cd ${quotePosixShell(linuxProjectRoot)} 2>/dev/null || true`,
    'for _orca_extra_dir in "$HOME/.local/bin" "$HOME/.cargo/bin"; do',
    '  if [ -d "$_orca_extra_dir" ]; then',
    '    case ":${PATH-}:" in',
    '      *":$_orca_extra_dir:"*) ;;',
    '      *) export PATH="${PATH:+$PATH:}$_orca_extra_dir" ;;',
    '    esac',
    '  fi',
    'done'
  ]

  candidates.forEach((candidate, index) => {
    const envLines = buildEnvExportLines(candidate.env)
    const lookup = buildPosixCommandPathLookupScript(
      { kind: 'literal', value: candidate.command },
      { skipWindowsMountDirs: true }
    )
    blocks.push(
      '_orca_probe_hit=$(',
      ...envLines.map((line) => `  ${line}`),
      ...lookup.split('\n').map((line) => `  ${line}`),
      '  if [ -n "$resolved" ]; then',
      `    printf '%s\\n%s\\n%s\\n' '${index}' "$resolved" "\${PATH-}"`,
      '  fi',
      ')',
      'if [ -n "$_orca_probe_hit" ]; then',
      '  printf \'%s\\n\' "$_orca_probe_hit"',
      '  exit 0',
      'fi'
    )
  })

  blocks.push('exit 127')
  return blocks.join('\n')
}

export async function probeWslLspCommandCandidates(params: {
  distro: string
  linuxProjectRoot: string
  candidates: readonly LspCommandCandidate[]
  runProcessImpl: typeof runProcessFn
  hostEnv?: NodeJS.ProcessEnv
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<ProbedWslLspCandidate | null> {
  if (params.candidates.length === 0) {
    return null
  }
  const probeScript = buildWslMultiCandidateProbeScript(params.linuxProjectRoot, params.candidates)
  const captured = buildWslCapturedLoginShellCommand(probeScript)
  const args = buildWslExecArgs(params.distro, ['/bin/sh', '-c', captured.command])
  const result = await params.runProcessImpl({
    program: windowsSystem32Binary('wsl.exe', params.hostEnv),
    args,
    env: params.hostEnv,
    timeoutMs: params.timeoutMs ?? DEFAULT_WSL_PROBE_TIMEOUT_MS,
    signal: params.signal
  })
  if (result.code !== 0) {
    return null
  }
  const payload = captured.readStdout(result.stdout)
  if (!payload) {
    return null
  }
  const lines = payload.replace(/\r\n/g, '\n').split('\n')
  const index = Number.parseInt(lines[0] ?? '', 10)
  const resolvedBinary = (lines[1] ?? '').trim()
  const guestPathEnv = lines[2] ?? ''
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= params.candidates.length ||
    !resolvedBinary
  ) {
    return null
  }
  return {
    candidate: params.candidates[index],
    resolvedBinary,
    guestPathEnv
  }
}

/**
 * Builds non-interactive `wsl.exe -d <distro> --exec /bin/sh -c ...` argv so interactive shell
 * banners/MOTD never touch stdout and corrupt LSP Content-Length frames.
 */
export function buildWslLspLaunchExecArgs(params: {
  distro: string
  linuxProjectRoot: string
  resolvedBinary: string
  candidateArgs: readonly string[]
  candidateEnv?: Readonly<Record<string, string>>
  extraEnv?: Readonly<Record<string, string>>
  guestPathEnv?: string
}): string[] {
  const mergedEnv: Record<string, string> = {}
  if (params.guestPathEnv) {
    mergedEnv.PATH = params.guestPathEnv
  }
  if (params.candidateEnv) {
    Object.assign(mergedEnv, params.candidateEnv)
  }
  if (params.extraEnv) {
    Object.assign(mergedEnv, params.extraEnv)
  }
  const launchLines = [
    ...buildEnvExportLines(mergedEnv),
    'cd "$1" || exit 127',
    'shift',
    '_orca_lsp_bin="$1"',
    'shift',
    'exec "$_orca_lsp_bin" "$@"'
  ]
  return buildWslExecArgs(params.distro, [
    '/bin/sh',
    '-c',
    launchLines.join('\n'),
    '_orca_lsp',
    params.linuxProjectRoot,
    params.resolvedBinary,
    ...params.candidateArgs
  ])
}
