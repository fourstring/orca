import { join } from 'node:path'
import { canProbeWslUncPath } from '../wsl/filesystem/unc-path-access'
import { windowsFsPath } from '../wsl/filesystem/wsl-unc-drive-fs-path'

export function orcaYamlPath(repoPath: string): string {
  return windowsFsPath(join(repoPath, 'orca.yaml'))
}

export function canProbeHookYamlPath(yamlPath: string): boolean {
  return canProbeWslUncPath(yamlPath)
}
