import { runProcess } from '@orca/process-host'
import {
  parseWslUncPath,
  type WslUncPathInfo as WslPathInfo
} from '../../../shared/file-access/wsl-paths'
import { buildWslExecArgs } from '../../../shared/shell/wsl/wsl-login-shell-command'
import { peekWslInstallation } from '../discovery/wsl-installation'
import { WSL_PROBE_TIMEOUT_MS, runWslExe, wslExeProcessSpec } from '../execution/wsl-exe-process'
import {
  getWslDirectoryProbeArgs,
  parseWslDirectoryProbeOutput
} from './wsl-directory-probe-command'

const EXTENDED_WSL_UNC_PREFIX = /^[\\/]{2}[.?][\\/]unc[\\/](?:wsl\.localhost|wsl\$)[\\/]/i

export function parseWslPath(windowsPath: string): WslPathInfo | null {
  if (process.platform !== 'win32') {
    return null
  }

  return parseWslUncPath(windowsPath)
}

export function isWslPath(path: string): boolean {
  return parseWslPath(path) !== null
}

/** Guard Win32 filesystem probes on \\wsl$ / \\wsl.localhost / \\?\UNC\wsl* when WSL is absent. */
export function canProbeWslUncPath(filePath: string): boolean {
  // On Windows 11 24H2 without WSL, touching \\wsl$ or \\?\UNC\wsl$ invokes P9NP -> wsl.exe --update.
  const isWslUnc =
    isWslPath(filePath) || (process.platform === 'win32' && EXTENDED_WSL_UNC_PREFIX.test(filePath))
  return !isWslUnc || peekWslInstallation() === 'present'
}

/** Probe inside the guest because Win32 9P stat can falsely report ENOENT; no authoritative answer returns null. */
export function wslUncDirectoryExistsAsync(uncPath: string): Promise<boolean | null> {
  if (process.platform !== 'win32') {
    return Promise.resolve(null)
  }
  const info = parseWslUncPath(uncPath)
  if (!info) {
    return Promise.resolve(null)
  }
  return runProcess(wslExeProcessSpec(getWslDirectoryProbeArgs(info), WSL_PROBE_TIMEOUT_MS))
    .then((result) => parseWslDirectoryProbeOutput(result.stdout))
    .catch(() => null)
}

/** Canonical guest path of a directory; Windows cannot follow guest symlinks over 9P. */
export async function resolveWslGuestRealDirAsync(
  distro: string,
  guestDir: string
): Promise<string | null> {
  try {
    // -m: a session's folder may not exist yet, but the profile symlink above it does.
    const realDir = (
      await runWslExe(buildWslExecArgs(distro, ['realpath', '-m', '--', guestDir]))
    ).trim()
    return realDir.startsWith('/') ? realDir : null
  } catch {
    return null
  }
}
