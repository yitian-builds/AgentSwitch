import type { ExecutionVerification } from './sentinel'
import type { AgentEvent } from './types'

type Claim = ExecutionVerification['claims'][number]
type Command = ExecutionVerification['evidence']['commands'][number]
type RunActivity = Pick<Extract<AgentEvent, { t: 'activity' }>, 'id' | 'type' | 'status' | 'detail'>

const claims: Record<Claim, RegExp> = {
  'tests-passed': /\btests? (?:have |all |were )*(?:passed|pass|succeeded|successful)\b|\ball tests? (?:pass|passed)\b|(?:测试|測試)[^，。\n]{0,20}(?:通过|通過|成功|全绿|全綠)|テスト[^、。\n]{0,20}(?:成功|通過|パス)/i,
  'build-passed': /\b(?:builds?|compilation|type[ -]?check(?:ing)?) (?:has |was )?(?:passed|pass|succeeded|successful|completed successfully)\b|(?:编译|編譯|构建|建置|型別檢查|类型检查|typecheck)[^，。\n]{0,18}(?:通过|通過|成功|0\s*(?:报错|錯誤|错误|エラー))|(?:ビルド|コンパイル|型チェック)[^、。\n]{0,20}(?:成功|通過|パス)/i,
  'lint-passed': /\blint(?:ing)? (?:has |was )?(?:passed|pass|succeeded|successful)\b|(?:lint|代码检查|程式碼檢查)[^，。\n]{0,14}(?:通过|通過|成功)|(?:lint|リント)[^、。\n]{0,14}(?:成功|通過|パス)/i,
  committed: /\b(?:committed|commit (?:created|succeeded))\b|已(?:经|經)?提交|コミット(?:しました|済み|に成功)/i,
  'files-updated': /\b(?:updated|modified|edited|changed) (?:the |\d+ )?(?:[\w./-]+ )?files?\b|已(?:经|經)?(?:修改|更新|编辑|編輯)[^，。\n]{0,22}(?:文件|檔案)|ファイル[^、。\n]{0,14}(?:更新|変更|修正)しました/i
}

const negative = /\b(?:no|never|not|haven['’]t|hasn['’]t|didn['’]t|wasn['’]t|weren['’]t|without|failed|failing|pending|would|will|should|if|whether)\b|未(?:能|有|被|通過|通过|提交|執行|执行|运行|執行|修改|更新|跑)|没(?:有|能|跑)|沒有|尚未|不(?:通过|通過|会|會|算)|失败|失敗|しません|していな|できな|なかった|未実施|未実行/i

export function detectClaims(reply: string): Claim[] {
  const prose = reply.replace(/^```[^\n]*\n[\s\S]*?(?:^```[^\n]*|$)/gm, '').replace(/^>.*$/gm, '')
  const clauses = prose.split(/[\n。！？;；，,、!?]|\.\s|\b(?:but|however|whereas)\b|但是|但(?=未|没|沒有|构建|建置|测试|測試)|ただし/i)
  return (Object.keys(claims) as Claim[]).filter((claim) =>
    clauses.some((clause) => claims[claim].test(clause) && !negative.test(clause)))
}

function commandPrograms(cmd: string): string[] {
  const command = cmd.trim().replace(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/i, '$2')
  const parts: string[] = []
  let quote = ''
  let start = 0
  for (let i = 0; i < command.length; i++) {
    const char = command[i]
    if (char === '\\' && quote !== "'") { i++; continue }
    if (quote) {
      if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    // A pipeline, fallback, background job or trailing command can mask a failed check.
    if (char === '|' || char === ';' || char === '\n' || char === '\r') return []
    if (char !== '&') continue
    if (command[i + 1] !== '&') return []
    parts.push(command.slice(start, i))
    start = i + 2
    i++
  }
  if (quote) return []
  parts.push(command.slice(start))
  return parts.map((part) => part.trim()
    .replace(/^(?:(?:[\w]+=[^\s]+|env|command|time|npx|uv run|poetry run|pnpm exec|yarn exec|bunx)\s+)*/i, '')
    .replace(/^(?:[^\s]+\/)+(?=[^\s]+)/, ''))
}

export function checkedCommandMatches(cmd: string, keyword: string): boolean {
  const lower = keyword.toLowerCase()
  return commandPrograms(cmd).some((part) => part.toLowerCase().includes(lower) &&
    !/^(?:echo|printf|true|false)\b/i.test(part))
}

const isCommit = (cmd: string): boolean =>
  commandPrograms(cmd).some((part) => /^git\s+commit\b/.test(part))

export function classifyCommand(cmd: string): Command['kind'] {
  const programs = commandPrograms(cmd)
  if (programs.some((part) => /^(?:vitest|jest|pytest|playwright\s+test|(?:go|cargo|swift)\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?=[:\s]|$)|xcodebuild\b.*\btest\b|python\S*\s+-m\s+(?:pytest|unittest)|make\s+test)\b/i.test(part))) return 'test'
  if (programs.some((part) => /^(?:eslint|swiftlint|ruff|golangci-lint|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?lint(?=[:\s]|$))\b/i.test(part))) return 'lint'
  if (programs.some((part) => /^(?:tsc|xcodebuild|make|cmake\s+--build|(?:cargo|go|swift|vite|next)\s+build|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|typecheck)(?=[:\s]|$))\b/i.test(part))) return 'build'
  if (programs.some((part) => /^git\s+(?:commit|push)\b/.test(part))) return 'git'
  return 'other'
}

/** Keep the final status of a tool invocation, which can arrive separately from its input. */
export function collectRunActivity(activities: Map<string, RunActivity>, event: AgentEvent): void {
  if (event.t !== 'activity' || event.type !== 'run') return
  const id = event.id ?? 'anonymous:' + activities.size
  const prior = activities.get(id)
  const detail = {
    input: event.detail?.input ?? prior?.detail?.input,
    exitCode: event.detail?.exitCode === undefined ? prior?.detail?.exitCode : event.detail.exitCode
  }
  activities.set(id, { id, type: event.type, status: event.status, detail })
}

export function executionCommands(activities: Iterable<RunActivity>): Command[] {
  return Array.from(activities).flatMap(({ type, status, detail }) => {
    const cmd = detail?.input?.trim()
    const exitCode = detail?.exitCode
    return type === 'run' && cmd ? [{ cmd, kind: classifyCommand(cmd), exitCode:
      status !== 'running' && typeof exitCode === 'number' && Number.isInteger(exitCode) ? exitCode : null }] : []
  })
}

export function boundedEvidence(commands: readonly Command[], redact = (cmd: string) => cmd): Command[] {
  return commands.slice(-8).map((command) => ({
    ...command, cmd: redact(command.cmd).replace(/[\r\n\t]+/g, ' ').slice(0, 200)
  }))
}

const kinds: Record<Exclude<Claim, 'files-updated'>, Command['kind']> = {
  'tests-passed': 'test', 'build-passed': 'build', 'lint-passed': 'lint', committed: 'git'
}

export function verifyExecution({ stepId, reply, activities, outputsCount, redact }: {
  stepId: string; reply: string; activities: Iterable<RunActivity>; outputsCount: number; redact?: (cmd: string) => string
}): ExecutionVerification | null {
  const detected = detectClaims(reply)
  if (!detected.length) return null
  const commands = executionCommands(activities)
  const mismatchReasons: string[] = []
  let contradicted = false
  for (const claim of detected) {
    if (claim === 'files-updated') {
      if (!outputsCount) mismatchReasons.push('sentinel.reason.missing.files-updated')
      continue
    }
    const latest = commands.filter(({ kind, cmd }) =>
      kind === kinds[claim] && (claim !== 'committed' || isCommit(cmd))).at(-1)
    if (!latest || latest.exitCode === null) mismatchReasons.push(`sentinel.reason.missing.${claim}`)
    else if (latest.exitCode !== 0) {
      contradicted = true
      mismatchReasons.push(`sentinel.reason.failed.${claim}`)
    }
  }
  return {
    stepId, claims: detected, evidence: { commands: boundedEvidence(commands, redact), modifiedFilesCount: outputsCount },
    status: contradicted ? 'contradicted' : mismatchReasons.length ? 'unverified' : 'verified', mismatchReasons
  }
}
