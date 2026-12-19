import type { Readable, Writable } from 'node:stream'
import type { PipedProcessSpawner } from '@orca/process-host/process-spec'
import { forceTerminateProcessTree } from '@orca/process-host/process-tree-termination'
import type { LspCommandCandidate } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type { WslLspUriTranslator } from './wsl-lsp-uri-translator'

const MAX_STDERR_TAIL_BYTES = 8_192

export type SpawnedLspProcessExit = {
  code: number | null
  signal: NodeJS.Signals | null
  stderrTail: string
  spawnError?: Error
}

export type SpawnedLspServerProcess = {
  readonly pid: number | undefined
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable | null
  readonly resolvedCommand: string
  readonly resolvedArgs: readonly string[]
  readonly candidate: LspCommandCandidate
  readonly wslDistro: string | null
  readonly uriTranslator: WslLspUriTranslator | null
  readonly exited: Promise<SpawnedLspProcessExit>
  kill(): Promise<void>
}

export function wrapSpawnedLspChild(params: {
  child: ReturnType<PipedProcessSpawner>
  resolvedCommand: string
  resolvedArgs: readonly string[]
  candidate: LspCommandCandidate
  wslDistro: string | null
  uriTranslator: WslLspUriTranslator | null
}): SpawnedLspServerProcess {
  const { child } = params
  const { stdin, stdout, stderr } = child
  if (!stdin || !stdout) {
    throw new Error('Spawned LSP process is missing piped stdin/stdout streams')
  }
  stdin.on('error', () => {})
  stdout.on('error', () => {})
  stderr?.on('error', () => {})

  let stderrTail = ''
  stderr?.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    stderrTail = (stderrTail + text).slice(-MAX_STDERR_TAIL_BYTES)
  })

  const exited = new Promise<SpawnedLspProcessExit>((resolve) => {
    let settled = false
    const finish = (outcome: SpawnedLspProcessExit): void => {
      if (!settled) {
        settled = true
        resolve(outcome)
      }
    }
    child.once('error', (error) =>
      finish({ code: null, signal: null, stderrTail, spawnError: error })
    )
    child.once('close', (code, signal) => finish({ code, signal, stderrTail }))
  })

  return {
    get pid() {
      return child.pid
    },
    stdin,
    stdout,
    stderr: stderr ?? null,
    resolvedCommand: params.resolvedCommand,
    resolvedArgs: params.resolvedArgs,
    candidate: params.candidate,
    wslDistro: params.wslDistro,
    uriTranslator: params.uriTranslator,
    exited,
    kill: async () => {
      await forceTerminateProcessTree(child).catch(() => false)
      try {
        child.kill('SIGKILL')
      } catch {
        /* already exited */
      }
    }
  }
}
