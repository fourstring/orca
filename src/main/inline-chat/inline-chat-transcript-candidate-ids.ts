import { splitOpenCodeSqliteCandidate } from '../../shared/agent-session/lifecycle/provider-handles/opencode-sqlite-session-path'
import { codexRolloutThreadId } from '../codex/history/cleanup/codex-rollout-names'

function pushDelimitedSuffixes(target: Set<string>, value: string, delimiter: '-' | '_'): void {
  target.add(value)
  for (let i = value.indexOf(delimiter); i !== -1; i = value.indexOf(delimiter, i + 1)) {
    if (i + 1 < value.length) {
      target.add(value.slice(i + 1))
    }
  }
}

/** Extract lowercased provider-session ID candidates from a transcript file path. */
export function extractInlineChatTranscriptCandidateIds(
  agent: string,
  filePath: string
): readonly string[] {
  const sqliteCandidate = splitOpenCodeSqliteCandidate(filePath, 'any')
  if (sqliteCandidate) {
    return [sqliteCandidate.sessionId.toLowerCase()]
  }
  const segments = filePath.split(/[\\/]/)
  const fileName = segments.at(-1) ?? ''
  if (agent === 'claude') {
    const lowerName = fileName.toLowerCase()
    return [
      ...(lowerName.endsWith('.jsonl') ? [lowerName.slice(0, -6)] : []),
      ...segments
        .slice(-3, -1)
        .filter(Boolean)
        .map((segment) => segment.toLowerCase())
    ]
  }
  if (agent === 'codex') {
    const normalized = fileName.replace(/\.orca-legacy-copy\.[^.\\/]+$/i, '')
    const threadId = codexRolloutThreadId(normalized)
    if (threadId !== null) {
      return [threadId]
    }
    const base = normalized.replace(/(?:\.jsonl)?(?:\.zst)?$/i, '').toLowerCase()
    const candidates = new Set<string>([base])
    pushDelimitedSuffixes(candidates, base.split('_')[0] ?? base, '-')
    return [...candidates]
  }
  const base = fileName.replace(/\.(?:jsonl(?:\.zst)?|json|db)$/i, '').toLowerCase()
  const parentDir = segments.at(-2)?.toLowerCase()
  const candidates = new Set<string>(parentDir ? [parentDir] : [])
  pushDelimitedSuffixes(candidates, base, '-')
  pushDelimitedSuffixes(candidates, base, '_')
  return [...candidates]
}
