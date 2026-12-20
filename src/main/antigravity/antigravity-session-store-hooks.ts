// Connects Antigravity ACP launch and fork/copy hooks to per-chat `--app-data-dir` session slots.

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { resolveProviderChildEnv } from '../provider-process/provider-process-launch'
import {
  isLegacyAgentSessionAccountHome,
  type AgentSessionAccountHome
} from '../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import type { AntigravityChatAuthConfig } from '../../shared/agent-accounts/antigravity/antigravity-chat-auth-config'
import type { AcpLaunchSpec } from '../acp/launch/acp-launch-contract'
import { antigravityOrcaHomeFolder } from './antigravity-agy-orca-home'
import { savedChatAuthOverridesAgyHost, savedChatAuthUsesAgyLogin } from './antigravity-chat-route'
import { antigravityUserHome } from './antigravity-chat-user-skills'
import { isSafeAntigravityConversationId } from './antigravity-brain-paths'
import {
  copyAntigravityAnnotationFile,
  stageAntigravitySessionMigration
} from './antigravity-session-migration'
import { statSafe } from './antigravity-session-migration-snapshots'
import {
  antigravityCanonicalAppDataDir,
  prepareAntigravitySessionStore,
  resolveAntigravitySessionSlot
} from './antigravity-session-store'
import {
  recordCommittedConversationInSlotOrigin,
  removeAntigravityCopyInProgressMarker,
  writeAntigravityCopyInProgressMarker
} from './antigravity-slot-origin-manifest'

// agy joins `--app-data-dir` beneath `--gemini-dir`, which otherwise follows the child's HOME
// (an `agy` wrapper may change it), so the slot's base is always passed explicitly.
const sessionSlotArgs = (geminiDir: string, appDataArg: string) => [
  '--gemini-dir',
  geminiDir,
  '--app-data-dir',
  appDataArg
]

function resolveAgyStoreContext(
  accountHome: AgentSessionAccountHome | undefined,
  env: Readonly<Record<string, string>>,
  antigravityChatAuth?: AntigravityChatAuthConfig
) {
  const userHome = antigravityUserHome(env)
  const isOrcaOwnedHome = Boolean(accountHome && antigravityOrcaHomeFolder(accountHome))
  const geminiDir =
    isOrcaOwnedHome && accountHome && isLegacyAgentSessionAccountHome(accountHome)
      ? accountHome.path
      : join(userHome, '.gemini')
  return {
    userHome,
    env: resolveProviderChildEnv({ env }, process.env),
    isOrcaOwnedHome,
    geminiDir,
    canonicalAppDataDir: antigravityCanonicalAppDataDir(geminiDir, isOrcaOwnedHome),
    isGoogleLogin: !antigravityChatAuth || savedChatAuthUsesAgyLogin(antigravityChatAuth),
    clearOverrideAuthState: !isOrcaOwnedHome && !savedChatAuthOverridesAgyHost(antigravityChatAuth)
  }
}

/** Stages a conversation copy or chat fork into an isolated slot without touching a live parent slot. */
export async function prepareAntigravityCopySlot(input: {
  dataDirectory: string
  sourceSessionId: string
  targetSessionId?: string
  providerSessionId: string
  geminiDir: string
  isOrcaOwnedHome: boolean
  userHome: string
  env?: NodeJS.ProcessEnv
  isGoogleLogin: boolean
  clearOverrideAuthState: boolean
  assertCurrent?: () => void
  platform?: NodeJS.Platform
}): Promise<{
  args: string[]
  slotDir: string
  finalize: (copiedSessionId: string) => Promise<void>
  cleanup: () => Promise<void>
}> {
  const plat = input.platform ?? process.platform
  const canonical = antigravityCanonicalAppDataDir(input.geminiDir, input.isOrcaOwnedHome)
  const parentSlot = resolveAntigravitySessionSlot(
    input.dataDirectory,
    input.sourceSessionId,
    input.geminiDir
  ).slotDir
  const [parentDbStat, parentMarkerStat] = isSafeAntigravityConversationId(input.providerSessionId)
    ? await Promise.all([
        statSafe(fs.lstat(join(parentSlot, 'conversations', `${input.providerSessionId}.db`))),
        statSafe(
          fs.lstat(join(parentSlot, 'conversations', `${input.providerSessionId}.db.migrating`))
        )
      ])
    : [null, null]
  const parentHasDb = Boolean(parentDbStat?.isFile() && !parentMarkerStat)
  const slotSessionId = input.targetSessionId ?? `copy-${randomUUID()}`
  const { appDataArg, slotDir } = resolveAntigravitySessionSlot(
    input.dataDirectory,
    slotSessionId,
    input.geminiDir
  )
  const existedBefore = Boolean(
    input.targetSessionId &&
    (await fs
      .lstat(slotDir)
      .then(() => true)
      .catch(() => false))
  )
  const existingConvFiles = existedBefore
    ? await fs
        .readdir(join(slotDir, 'conversations'))
        .then((names) => new Set(names))
        .catch(() => null)
    : null
  const existingAnnotationFiles = existedBefore
    ? await fs
        .readdir(join(slotDir, 'annotations'))
        .then((names) => new Set(names))
        .catch(() => new Set<string>())
    : null
  let finalized = false
  const removePathVerified = async (target: string, recursive = false) => {
    await fs.rm(target, { recursive, force: true })
    if (await statSafe(fs.lstat(target))) {
      throw new Error(`Failed to remove staged Antigravity artifact at ${target}`)
    }
  }
  const removeParentCopy = async () => {
    if (!isSafeAntigravityConversationId(input.providerSessionId)) {
      return
    }
    const base = join(slotDir, 'conversations', `${input.providerSessionId}.db`)
    await Promise.all([
      ...['', '-wal', '-shm', '-journal', '.migrating'].map((s) =>
        removePathVerified(`${base}${s}`)
      ),
      removePathVerified(join(slotDir, 'annotations', `${input.providerSessionId}.pbtxt`)),
      removePathVerified(join(slotDir, 'brain', input.providerSessionId), true)
    ])
  }
  const cleanup = async () => {
    if (!input.targetSessionId) {
      await fs.rm(slotDir, { recursive: true, force: true }).catch(() => undefined)
      return
    }
    if (finalized) {
      return
    }
    // Never clear `.orca-copy-in-progress.json` if staged parent artifacts remain unremoved.
    await removeParentCopy()
    if (!existedBefore) {
      await Promise.all([
        removePathVerified(join(slotDir, 'conversations'), true),
        removePathVerified(join(slotDir, 'annotations'), true),
        removePathVerified(join(slotDir, 'brain'), true)
      ])
      await removeAntigravityCopyInProgressMarker(slotDir)
      await fs.rm(slotDir, { recursive: true, force: true }).catch(() => undefined)
      return
    }
    if (existingConvFiles) {
      const currentFiles = await fs.readdir(join(slotDir, 'conversations')).catch(() => [])
      const currentAnnotations = await fs.readdir(join(slotDir, 'annotations')).catch(() => [])
      await Promise.all([
        ...currentFiles
          .filter((name) => !existingConvFiles.has(name))
          .map((name) => removePathVerified(join(slotDir, 'conversations', name))),
        ...currentAnnotations
          .filter((name) => !existingAnnotationFiles?.has(name))
          .map((name) => removePathVerified(join(slotDir, 'annotations', name)))
      ])
    }
    await removeAntigravityCopyInProgressMarker(slotDir)
  }
  try {
    if (input.targetSessionId) {
      await writeAntigravityCopyInProgressMarker(slotDir, input.providerSessionId)
    }
    await prepareAntigravitySessionStore({
      dataDirectory: input.dataDirectory,
      sessionId: slotSessionId,
      geminiDir: input.geminiDir,
      canonicalAppDataDir: canonical,
      isOrcaOwnedHome: input.isOrcaOwnedHome,
      userHome: input.userHome,
      env: input.env,
      isGoogleLogin: input.isGoogleLogin,
      clearOverrideAuthState: input.clearOverrideAuthState,
      resumeNativeId: input.providerSessionId,
      sourceSlotDir: parentHasDb ? parentSlot : canonical,
      moveSource: false,
      temporaryCopySlot: !input.targetSessionId,
      assertCurrent: input.assertCurrent,
      platform: plat
    })
    // Recover any annotation left stranded in canonical; propagate non-ENOENT access errors instead of publishing an annotation-less child.
    if (parentHasDb && isSafeAntigravityConversationId(input.providerSessionId)) {
      const stagedAnnotation = join(slotDir, 'annotations', `${input.providerSessionId}.pbtxt`)
      const stagedAnnotationStat = await statSafe(fs.lstat(stagedAnnotation))
      if (!stagedAnnotationStat?.isFile()) {
        await copyAntigravityAnnotationFile(
          canonical,
          slotDir,
          input.providerSessionId,
          plat,
          input.assertCurrent
        )
      }
    }
  } catch (error) {
    await cleanup().catch(() => undefined)
    throw error
  }
  return {
    args: sessionSlotArgs(input.geminiDir, appDataArg),
    slotDir,
    finalize: async (copiedSessionId: string) => {
      if (input.targetSessionId) {
        await removeParentCopy()
        await removeAntigravityCopyInProgressMarker(slotDir)
        await recordCommittedConversationInSlotOrigin(slotDir, copiedSessionId, {
          canonicalAppDataDir: canonical,
          geminiDir: input.geminiDir,
          isOrcaOwnedHome: input.isOrcaOwnedHome
        })
        finalized = true
        return
      }
      await fs.mkdir(join(canonical, 'conversations'), { recursive: true, mode: 0o700 })
      const sourceChildAnnotation = await statSafe(
        fs.lstat(join(slotDir, 'annotations', `${copiedSessionId}.pbtxt`))
      )
      await stageAntigravitySessionMigration(
        slotDir,
        canonical,
        copiedSessionId,
        false,
        plat,
        input.assertCurrent
      )
      if (sourceChildAnnotation?.isFile()) {
        const publishedChildAnnotation = await statSafe(
          fs.lstat(join(canonical, 'annotations', `${copiedSessionId}.pbtxt`))
        )
        if (!publishedChildAnnotation?.isFile()) {
          throw new Error(
            `Published Antigravity copy is missing annotation sidecar for ${copiedSessionId}`
          )
        }
      }
      finalized = true
    },
    cleanup
  }
}

export const ANTIGRAVITY_SESSION_STORE_HOOKS: Pick<
  AcpLaunchSpec,
  'prepareSessionStore' | 'prepareCopyStore'
> = {
  prepareSessionStore: async ({
    sessionId,
    dataDirectory,
    accountHome,
    env,
    antigravityChatAuth,
    resumeNativeId,
    assertCurrent
  }) => {
    const ctx = resolveAgyStoreContext(accountHome, env, antigravityChatAuth)
    const { appDataArg } = resolveAntigravitySessionSlot(dataDirectory, sessionId, ctx.geminiDir)
    const { commitMigration, discardMigration } = await prepareAntigravitySessionStore({
      ...ctx,
      dataDirectory,
      sessionId,
      resumeNativeId,
      assertCurrent
    })
    return {
      args: sessionSlotArgs(ctx.geminiDir, appDataArg),
      commitMigration,
      discardMigration
    }
  },
  prepareCopyStore: ({ accountHome, env, antigravityChatAuth, ...rest }) =>
    prepareAntigravityCopySlot({
      ...resolveAgyStoreContext(accountHome, env, antigravityChatAuth),
      ...rest
    })
}
