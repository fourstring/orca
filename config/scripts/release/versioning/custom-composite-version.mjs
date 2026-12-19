#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  compareCompositeAppVersions,
  formatCompositeOrcaVersion,
  parseCompositeOrcaVersion,
  parsePlainSemver
} from '../../../../src/shared/app-lifecycle/identity/orca-composite-version.ts'
import { isDirectInvocation } from '../../tool-invocation/script-entry-detection.mjs'

function isCompositePrerelease(version) {
  const composite = parseCompositeOrcaVersion(version)
  if (!composite) {
    return false
  }
  const target = parsePlainSemver(
    composite.hasExplicitProjectVersion ? composite.projectVersion : composite.upstreamVersion
  )
  return target !== null && target.prerelease.length > 0
}

const ROOT_DIR = resolve(import.meta.dirname, '../../../..')
const PACKAGE_JSON_PATH = join(ROOT_DIR, 'package.json')

export function bumpProjectSemver(currentProjectVersion, spec) {
  if (spec !== 'major' && spec !== 'minor' && spec !== 'patch') {
    return spec.trim().replace(/^v/i, '')
  }
  const parsed = parsePlainSemver(currentProjectVersion)
  if (!parsed) {
    throw new Error(`Current project version is not valid SemVer: ${currentProjectVersion}`)
  }
  const [major, minor, patch] = parsed.core.map((part) => Number.parseInt(part, 10))
  if (spec === 'major') {
    return `${major + 1}.0.0`
  }
  if (spec === 'minor') {
    return `${major}.${minor + 1}.0`
  }
  return `${major}.${minor}.${patch + 1}`
}

function readArg(argv, flag) {
  const idx = argv.indexOf(flag)
  if (idx === -1) {
    return null
  }
  const next = argv[idx + 1]
  if (!next || next.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`)
  }
  return next
}

export function runCustomCompositeVersionCli(
  argv = process.argv.slice(2),
  packageJsonPath = PACKAGE_JSON_PATH
) {
  const pkgText = readFileSync(packageJsonPath, 'utf8')
  const pkg = JSON.parse(pkgText)
  const currentRaw = String(pkg.version ?? '').trim()
  const parsed = parseCompositeOrcaVersion(currentRaw)

  const compareCandidate = readArg(argv, '--compare')
  if (compareCandidate) {
    const compareCurrent = readArg(argv, '--current') ?? currentRaw
    const relation = compareCompositeAppVersions(compareCandidate, compareCurrent)
    if (relation === 'invalid') {
      throw new Error(`Invalid version comparison inputs: ${compareCandidate} vs ${compareCurrent}`)
    }
    return { candidate: compareCandidate, current: compareCurrent, relation }
  }

  if (argv.includes('--check')) {
    if (!parsed || !parsed.hasExplicitProjectVersion) {
      throw new Error(
        `package.json version "${currentRaw}" must use <upstream>-custom.<project> format (e.g. 1.4.214-custom.0.1.0)`
      )
    }
    const canonical = formatCompositeOrcaVersion(
      parsed.upstreamVersion,
      parsed.projectVersion,
      parsed.buildMetadata
    )
    if (canonical !== currentRaw) {
      throw new Error(
        `package.json version "${currentRaw}" is not canonical; expected "${canonical}"`
      )
    }
    return {
      version: canonical,
      upstreamVersion: parsed.upstreamVersion,
      projectVersion: parsed.projectVersion,
      isPrerelease: isCompositePrerelease(canonical)
    }
  }

  const nextUpstreamArg = readArg(argv, '--upstream')
  const nextProjectArg = readArg(argv, '--project')
  if (!nextUpstreamArg && !nextProjectArg) {
    if (!parsed) {
      throw new Error(`package.json version "${currentRaw}" is not valid`)
    }
    return {
      version: currentRaw,
      upstreamVersion: parsed.upstreamVersion,
      projectVersion: parsed.projectVersion,
      hasExplicitProjectVersion: parsed.hasExplicitProjectVersion,
      isPrerelease: isCompositePrerelease(currentRaw)
    }
  }

  if (!parsed) {
    throw new Error(`Cannot update malformed package.json version "${currentRaw}"`)
  }
  const upstreamVersion = nextUpstreamArg
    ? nextUpstreamArg.trim().replace(/^v/i, '')
    : parsed.upstreamVersion
  const projectVersion = nextProjectArg
    ? bumpProjectSemver(parsed.projectVersion, nextProjectArg)
    : parsed.hasExplicitProjectVersion
      ? parsed.projectVersion
      : '0.1.0'
  const nextVersion = formatCompositeOrcaVersion(upstreamVersion, projectVersion)
  pkg.version = nextVersion
  writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  return {
    previousVersion: currentRaw,
    version: nextVersion,
    upstreamVersion,
    projectVersion,
    isPrerelease: isCompositePrerelease(nextVersion)
  }
}

if (isDirectInvocation(import.meta.url, process.argv[1])) {
  const output = runCustomCompositeVersionCli()
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
}
