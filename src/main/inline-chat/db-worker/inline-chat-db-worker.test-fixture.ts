// Runs the inline-chat DB worker's real request handler behind the same async worker-queue
// boundary so unit tests execute real SQLite without building out/main/inline-chat-db-worker-entry.js.
import { inProcessWorker } from '../../worker-threads/in-process-worker.test-fixture'
import type { InlineChatDatabaseOpenOptions } from '../inline-chat-database-types'
import {
  InlineChatDbWorkerClient,
  setSharedInlineChatDbWorkerFactory,
  type InlineChatDatabaseHandle
} from './inline-chat-db-worker-client'
import { closeInlineChatDbStores, handleInlineChatDbRequest } from './inline-chat-db-worker-entry'

export function createInProcessInlineChatDbWorkerClient(): InlineChatDbWorkerClient {
  return new InlineChatDbWorkerClient(inProcessWorker(handleInlineChatDbRequest).factory)
}

export function installInProcessInlineChatDbWorker(): () => void {
  setSharedInlineChatDbWorkerFactory(inProcessWorker(handleInlineChatDbRequest).factory)
  return () => {
    setSharedInlineChatDbWorkerFactory(null)
    closeInlineChatDbStores()
  }
}

export async function openInProcessInlineChatDatabase(
  dbPath: string,
  options?: InlineChatDatabaseOpenOptions
): Promise<{ client: InlineChatDbWorkerClient; db: InlineChatDatabaseHandle }> {
  const client = createInProcessInlineChatDbWorkerClient()
  const db = await client.openDatabase(dbPath, options)
  return { client, db }
}

export { closeInlineChatDbStores }
