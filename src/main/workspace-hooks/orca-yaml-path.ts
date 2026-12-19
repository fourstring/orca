import { join } from 'node:path'
import { peekWslInstallation } from '../wsl/discovery/wsl-installation'
import { isWslPath } from '../wsl/filesystem/unc-path-access'
import { windowsFsPath } from '../wsl/filesystem/wsl-unc-drive-fs-path'

const EXTENDED_WSL_UNC_PREFIX = /^[\\/]{2}[.?][\\/]unc[\\/](?:wsl\.localhost|wsl\$)[\\/]/i

export function orcaYamlPath(repoPath: string): string {
  return windowsFsPath(join(repoPath, 'orca.yaml'))
}

export function canProbeHookYamlPath(yamlPath: string): boolean {
  // On Windows 11 24H2 without WSL, touching \\wsl$ or \\?\UNC\wsl$ invokes P9NP -> wsl.exe --update.
  const isWslUnc =
    isWslPath(yamlPath) || (process.platform === 'win32' && EXTENDED_WSL_UNC_PREFIX.test(yamlPath))
  return !isWslUnc || peekWslInstallation() === 'present'
}
