// Async worker locator for Antigravity checkpoint forks (zero sync fs on Electron main).

import { locateForeignSqliteReaderEntry } from '../foreign-sqlite-readers/foreign-sqlite-reader-entry-path'
import { ForeignSqliteReaderClient } from '../foreign-sqlite-readers/foreign-sqlite-reader-client'
import { spawnWorkerThread } from '../worker-threads/worker-thread-spawn'
import type {
  AntigravityCheckpointForkRequest,
  AntigravityCheckpointForkResult
} from './antigravity-checkpoint-fork-contract'

let sharedClient: Promise<ForeignSqliteReaderClient> | null = null

function getAntigravityForkWorkerClient(): Promise<ForeignSqliteReaderClient> {
  if (sharedClient) {
    return sharedClient
  }
  const pending = locateForeignSqliteReaderEntry(__dirname).then((workerPath) => {
    if (!workerPath && sharedClient === pending) {
      sharedClient = null
    }
    return new ForeignSqliteReaderClient({
      workerFactory: () => {
        if (!workerPath) {
          throw new Error(`Foreign SQLite reader worker entry not found under ${__dirname}`)
        }
        return spawnWorkerThread(workerPath, { name: 'orca-foreign-sqlite-reader' })
      }
    })
  })
  sharedClient = pending
  return pending
}

export async function runAntigravityCheckpointForkViaWorker(
  request: AntigravityCheckpointForkRequest
): Promise<AntigravityCheckpointForkResult> {
  const client = await getAntigravityForkWorkerClient()
  return client.runAntigravityCheckpointFork(request)
}

export async function waitForAntigravityForkWorkerRetired(): Promise<void> {
  if (!sharedClient) {
    return
  }
  const client = await sharedClient.catch(() => null)
  await client?.antigravityCheckpointForkRetired().catch(() => undefined)
}
