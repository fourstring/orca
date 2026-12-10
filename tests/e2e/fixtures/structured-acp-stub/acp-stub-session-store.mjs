import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { dirname } from 'node:path'
import process from 'node:process'

export const DEFAULT_MODEL_ID = 'stub/inline-chat-default'
export const ALT_MODEL_ID = 'stub/inline-chat-alt'
export const DEFAULT_MODE_ID = 'build'

export const AVAILABLE_MODELS = [
  { id: DEFAULT_MODEL_ID, name: 'Stub Default' },
  { id: ALT_MODEL_ID, name: 'Stub Alt' }
]

export const AVAILABLE_MODES = [
  {
    id: 'build',
    name: 'Build',
    description: 'Default mode with approval-gated tools.'
  },
  {
    id: 'plan',
    name: 'Plan',
    description: 'Read-only exploration mode.'
  }
]

export function createStubSessionStore({
  version,
  defaultCwd,
  defaultModelId,
  logFile,
  stateFile
}) {
  let idSeq = 0
  let writeSeq = 0
  let logDirReady = false
  /** @type {Map<string, any>} */
  const sessions = new Map()

  function shortToken() {
    idSeq += 1
    return `${process.pid.toString(36)}${idSeq.toString(36)}${randomBytes(3).toString('hex')}`
  }

  function mintSessionId(prefix = 'ses_stub') {
    return `${prefix}_${shortToken()}`
  }

  // Original message IDs end in a letter so OpenCode 2's fork-coverage regex (`/^(msg_.+)_([0-9]+)$/`) only matches copied rows.
  function mintMessageId(suffixLetter) {
    return `msg_${shortToken()}${suffixLetter}`
  }

  function appendLedger(entry) {
    if (!logFile) {
      return
    }
    try {
      if (!logDirReady) {
        mkdirSync(dirname(logFile), { recursive: true })
        logDirReady = true
      }
      appendFileSync(logFile, `${JSON.stringify({ ts: Date.now(), pid: process.pid, ...entry })}\n`)
    } catch {
      // Ledger write failures must never break protocol stdio.
    }
  }

  function writeAtomicJson(filePath, payload) {
    if (!filePath) {
      return
    }
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const content = JSON.stringify(payload)
      writeSeq += 1
      const tempPath = `${filePath}.${process.pid}.${writeSeq}.tmp`
      writeFileSync(tempPath, content)
      try {
        renameSync(tempPath, filePath)
      } catch {
        writeFileSync(filePath, content)
      }
    } catch {
      // Marker write errors must not break protocol stdio.
    }
  }

  function readPersistedSessions() {
    if (!stateFile) {
      return {}
    }
    try {
      if (!existsSync(stateFile)) {
        return {}
      }
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      return parsed &&
        typeof parsed === 'object' &&
        parsed.sessions &&
        typeof parsed.sessions === 'object'
        ? parsed.sessions
        : {}
    } catch {
      return {}
    }
  }

  function hydrateFromDisk() {
    const persisted = readPersistedSessions()
    for (const [id, record] of Object.entries(persisted)) {
      if (!sessions.has(id) && record && typeof record === 'object') {
        sessions.set(id, record)
      }
    }
    return persisted
  }

  function persistSession(sessionId, deleted = false) {
    if (!stateFile) {
      return
    }
    try {
      const merged = readPersistedSessions()
      if (deleted) {
        delete merged[sessionId]
      } else {
        const session = sessions.get(sessionId)
        if (session) {
          merged[sessionId] = session
        }
      }
      writeAtomicJson(stateFile, { version: 1, sessions: merged })
    } catch {
      // State persistence errors must not crash active sessions.
    }
  }

  function createSessionRecord({
    sessionId,
    cwd,
    modelId,
    modeId,
    parentSessionId = null,
    forkedFromSessionId = null,
    history = []
  }) {
    const now = Date.now()
    return {
      sessionId,
      cwd: cwd || defaultCwd || process.cwd(),
      modelId: modelId || defaultModelId || DEFAULT_MODEL_ID,
      modeId: modeId || DEFAULT_MODE_ID,
      customConfig: {},
      turnCount: history.length,
      parentSessionId,
      forkedFromSessionId,
      version,
      createdAt: now,
      updatedAt: now,
      history
    }
  }

  function ensureSession(sessionId, cwd) {
    if (sessions.has(sessionId)) {
      return sessions.get(sessionId)
    }
    const persisted = readPersistedSessions()
    if (persisted[sessionId]) {
      sessions.set(sessionId, persisted[sessionId])
      return persisted[sessionId]
    }
    const created = createSessionRecord({ sessionId, cwd })
    sessions.set(sessionId, created)
    return created
  }

  function buildConfigOptions(session) {
    const modelKnown = AVAILABLE_MODELS.some((model) => model.id === session.modelId)
    const modelChoices = modelKnown
      ? AVAILABLE_MODELS
      : [...AVAILABLE_MODELS, { id: session.modelId, name: session.modelId }]
    const modeKnown = AVAILABLE_MODES.some((mode) => mode.id === session.modeId)
    const modeChoices = modeKnown
      ? AVAILABLE_MODES
      : [...AVAILABLE_MODES, { id: session.modeId, name: session.modeId }]
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: session.modelId,
        options: modelChoices.map((model) => ({ value: model.id, name: model.name }))
      },
      {
        id: 'mode',
        name: 'Session Mode',
        category: 'mode',
        type: 'select',
        currentValue: session.modeId,
        options: modeChoices.map((mode) => ({
          value: mode.id,
          name: mode.name,
          ...(mode.description ? { description: mode.description } : {})
        }))
      }
    ]
  }

  function buildModelsState(session) {
    const modelKnown = AVAILABLE_MODELS.some((model) => model.id === session.modelId)
    const modelChoices = modelKnown
      ? AVAILABLE_MODELS
      : [...AVAILABLE_MODELS, { id: session.modelId, name: session.modelId }]
    return {
      currentModelId: session.modelId,
      availableModels: modelChoices.map((model) => ({
        modelId: model.id,
        name: model.name
      }))
    }
  }

  function buildModesState(session) {
    return {
      currentModeId: session.modeId,
      availableModes: AVAILABLE_MODES.map((mode) => ({ ...mode }))
    }
  }

  function buildSessionPayload(session, includeSessionId = false) {
    return {
      ...(includeSessionId ? { sessionId: session.sessionId } : {}),
      configOptions: buildConfigOptions(session),
      models: buildModelsState(session),
      modes: buildModesState(session)
    }
  }

  return {
    sessions,
    shortToken,
    mintSessionId,
    mintMessageId,
    appendLedger,
    writeAtomicJson,
    hydrateFromDisk,
    persistSession,
    createSessionRecord,
    ensureSession,
    buildConfigOptions,
    buildSessionPayload
  }
}
