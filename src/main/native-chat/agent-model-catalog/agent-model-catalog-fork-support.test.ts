import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createAgentModelCatalogFilePersistence } from './agent-model-catalog-persistence'
import { AgentModelCatalogStore } from './agent-model-catalog-store'

const tempDirs: string[] = []
const openPersistences: { close: () => Promise<void> }[] = []

afterEach(async () => {
  await Promise.all(openPersistences.splice(0).map((p) => p.close().catch(() => {})))
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createTempStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'orca-model-catalog-fork-'))
  tempDirs.push(dir)
  return dir
}

function openTestPersistence(dir: string) {
  const persistence = createAgentModelCatalogFilePersistence(dir)
  openPersistences.push(persistence)
  return persistence
}

const models = (ids: readonly string[]) =>
  ids.map((id) => ({ id, label: id, isDefault: false, efforts: [] }))

it('persists ACP forkSupport, re-probes legacy entries lacking it once, and avoids loops when unobserved', async () => {
  const now = 1_000_000
  const dir = await createTempStateDir()
  const fp = 'acp-agent-fp'
  const open = async (requiresForkDiscovery: boolean) => {
    const store = new AgentModelCatalogStore({ now: () => now })
    if (requiresForkDiscovery) {
      store.setRequiresForkSupportDiscovery(['antigravity'])
    }
    const persistence = openTestPersistence(dir)
    await store.attachPersistence(persistence)
    store.observeInputs(fp, 'same-cli-stamp')
    return { store, persistence }
  }

  // Simulate a legacy cached row written before forkSupport was persisted.
  const legacy = await open(false)
  await legacy.store.refresh(fp, 'antigravity', async () => ({
    origin: 'probe',
    models: models(['model-a'])
  }))
  await legacy.persistence.close()

  // After upgrade: cached models remain readable, while missing forkSupport makes the entry due.
  const upgraded = await open(true)
  expect(upgraded.store.get(fp)?.models.map((m) => m.id)).toEqual(['model-a'])
  expect(upgraded.store.get(fp)?.forkSupport).toBeUndefined()
  expect(upgraded.store.probeDue(fp)).toBe(true)

  // If a probe settles without yielding forkSupport, it must not busy-loop on the same inputs.
  await upgraded.store.refresh(fp, 'antigravity', async () => ({
    origin: 'probe',
    models: models(['model-a'])
  }))
  expect(upgraded.store.probeDue(fp)).toBe(false)

  // Out-of-band observation backfills and persists forkSupport across restarts.
  upgraded.store.recordForkSupport('antigravity', 'supported')
  expect(upgraded.store.get(fp)?.forkSupport).toBe('supported')
  await upgraded.persistence.close()

  const restarted = await open(true)
  expect(restarted.store.get(fp)?.forkSupport).toBe('supported')
  expect(restarted.store.probeDue(fp)).toBe(false)
})
