import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { StoredThread } from '@shared/chat'
import type { ExecutionVerification } from '@shared/sentinel'
import { buildStepRelay, buildThreadRelay, formatRelayForPrompt, readRelayPacket, relayReason, relaySourceFromHistory, resolveRelayPath,
  toRelayRef, updateRelayPacket, writeRelayPacket, type StepRelayInput } from './relayPacket'

const from = { profileId: 'alpha', kind: 'claude' as const, actualModel: 'small' }
const to = { profileId: 'beta', kind: 'codex' as const }
const verification: ExecutionVerification = { stepId: 'example', status: 'contradicted', claims: ['tests-passed'],
  evidence: { commands: [{ kind: 'test', cmd: 'npm test', exitCode: 1 }], modifiedFilesCount: 1 },
  mismatchReasons: ['sentinel.reason.failed.tests-passed'] }
const fixture: StepRelayInput = {
  goal: 'Implement the sample\n\nOther material', from, to, reason: 'cross-model', createdAt: 123,
  stepId: 'example', outputs: [{ status: 'M', path: 'src/example.ts' }], diffStats: new Map([['src/example.ts', '+4/-2']]),
  verification, verdict: { status: 'REJECT', reason: 'Check the failure' },
  mergeReports: [{ batchId: 'example-batch', mode: 'parallel', isolated: true, appliedFiles: [],
    conflicts: [{ path: 'src/example.ts', reason: 'overlap', stepIds: ['example'], accounts: [], savedCopies: [] }] }],
  sourceOutput: '.agentswitch/runs/one/step-1.md', locale: 'en'
}
let root: string
let project: string
let runs: string
let userData: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentswitch-relay-'))
  project = join(root, 'example-project')
  runs = join(project, '.agentswitch', 'runs', 'one')
  userData = join(root, 'user-data')
  mkdirSync(runs, { recursive: true })
  mkdirSync(userData)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('Relay packets', () => {
  it('deterministically fills the five slots from step evidence and localizes the prompt', () => {
    const packet = buildStepRelay(fixture)
    expect(buildStepRelay(fixture)).toEqual(packet)
    expect(packet).toMatchObject({
      goal: 'Implement the sample', to: { ...to, reason: 'cross-model' }, generatedBy: 'deterministic',
      changes: { conflictDir: '.agentswitch/runs/one/conflicts/', files: [{ status: 'M', path: 'src/example.ts', diffStat: '+4/-2' }] },
      verification: { status: 'failed', sentinelStatus: 'contradicted', commands: [{ cmd: 'npm test', exitCode: 1 }] }
    })
    expect(packet.openRisks).toContain('sentinel.reason.failed.tests-passed')
    const prompt = formatRelayForPrompt(packet, 'en')
    expect(prompt.match(/^### .+$/gm)).toEqual(['### Goal', '### Changes', '### Verification', '### Risks', '### Next step'])
    expect(prompt).toContain('The most recent test command failed.')
    expect(prompt).toContain('Full output in `.agentswitch/runs/one/step-1.md`')
    expect(prompt).not.toContain('sentinel.reason.')
  })

  it('bounds prompt and reference sizes and keeps all five headings', () => {
    const packet = buildStepRelay({ ...fixture, outputs: Array.from({ length: 32 }, (_, index) => ({
      path: 'src/' + 'fixture'.repeat(50) + index, status: 'A' as const
    })), error: '中'.repeat(2000), goal: '🌏'.repeat(1000) })
    expect(packet.changes.files).toHaveLength(30)
    expect(formatRelayForPrompt(packet)).toContain('### 下一步')
    expect(formatRelayForPrompt(packet).length).toBeLessThanOrEqual(2500)
    const path = join(runs, 'relay-' + 'a'.repeat(205) + '.json')
    const ref = toRelayRef({ ...packet, edited: true }, path, project)
    expect(Buffer.byteLength(JSON.stringify(ref))).toBeLessThan(300)
    expect(ref.packetPath).toBe('.agentswitch/runs/one/relay-' + 'a'.repeat(205) + '.json')
  })

  it.each([
    ['alpha', 'small', false, 4000, null],
    ['alpha', 'small', false, 4001, 'manual'],
    ['beta', 'small', false, 2, 'cross-model'],
    ['alpha', 'large', false, 2, 'cross-model'],
    ['alpha', 'small', true, 2, 'worktree']
  ] as const)('routes account %s model %s isolated %s content length %s', (profileId, model, worktreeIsolated, length, reason) => {
    expect(relayReason({ profileId: 'alpha', model: 'small', worktreeIsolated }, { profileId, model }, 'x'.repeat(length), 4000)).toBe(reason)
  })

  it('cleans up a staged JSON file if the final rename fails', async () => {
    const path = join(runs, 'relay-example.json')
    mkdirSync(path)
    await expect(writeRelayPacket(path, buildStepRelay(fixture))).rejects.toThrow()
    expect(readdirSync(runs)).toEqual(['relay-example.json'])
    expect(readdirSync(path)).toEqual([])
  })

  it('rejects traversal, symlinks and files outside the white list when reading or editing', async () => {
    const packet = buildStepRelay(fixture)
    await writeRelayPacket(join(project, 'relay-outside.json'), packet)
    await writeRelayPacket(join(runs, 'relay-example.json'), packet)
    symlinkSync(join(project, 'relay-outside.json'), join(runs, 'relay-linked.json'))
    for (const path of ['relay-outside.json', '.agentswitch/runs/../runs/one/relay-example.json',
      '.agentswitch/runs/one/relay-linked.json', join(runs, 'relay-example.json')]) {
      await expect(resolveRelayPath(project, path, userData)).rejects.toThrow()
      await expect(updateRelayPacket(project, path, { goal: 'Unsafe' }, userData, 'en')).rejects.toThrow()
    }
    const good = '.agentswitch/runs/one/relay-example.json'
    symlinkSync(join(project, 'relay-outside.json'), join(runs, 'relay-example.md'))
    await expect(updateRelayPacket(project, good, { goal: 'Unsafe sibling' }, userData, 'en')).rejects.toThrow()
    expect(await readRelayPacket(join(runs, 'relay-example.json'))).toEqual(packet)
  })

  it('edits only the allowed slots and keeps the Markdown and verification evidence in sync', async () => {
    const path = join(runs, 'relay-example.json')
    const route = '.agentswitch/runs/one/relay-example.json'
    const packet = buildStepRelay(fixture)
    await writeRelayPacket(path, packet)
    await expect(updateRelayPacket(project, route, { verification: {} }, userData, 'en')).rejects.toThrow()
    await expect(updateRelayPacket(project, route, { changes: { files: [{ path: '../outside' }] } }, userData, 'en')).rejects.toThrow()
    const ref = await updateRelayPacket(project, route,
      { goal: 'New goal', nextInstruction: 'Do a fresh check', openRisks: ['Dependency'],
        changes: { files: [{ path: 'src/new.ts' }] } }, userData, 'en')
    expect(ref.edited).toBe(true)
    const edited = await readRelayPacket(path)
    expect(edited.changes.files).toEqual([{ path: 'src/new.ts', diffStat: '+4/-2', status: 'M' }])
    expect(edited.verification).toEqual(packet.verification)
    expect(readFileSync(join(runs, 'relay-example.md'), 'utf8')).toBe(formatRelayForPrompt(edited, 'en'))
  })

  it('exports recent local context and a relative reference that works without a project', async () => {
    const workspace = join(userData, 'workspaces', 'thread-example')
    mkdirSync(workspace, { recursive: true })
    const agent = { profileId: from.profileId, kind: from.kind, name: 'Fixture', model: null }
    const thread: StoredThread = {
      id: 'thread-example', title: 'Relay example', projectDir: null, workdir: workspace, participants: [],
      driver: agent, activeTurn: null, pause: null, createdAt: 1, updatedAt: 2,
      messages: Array.from({ length: 9 }, (_, index) => ({
        role: 'user', id: 'message-' + index, turnId: 'turn-' + index, driver: agent,
        mentions: [], attachments: [], createdAt: index + 1, text: 'fixture-' + index + ' ' + 'x'.repeat(620)
      }))
    }
    const result = await buildThreadRelay(thread, to, 'context-doctor', workspace, { refRoot: userData, locale: 'en' })
    const target = await resolveRelayPath(null, result.ref.packetPath, userData)
    const packet = await readRelayPacket(target.path)
    expect(packet.goal).toContain('fixture-8')
    expect(packet.to.reason).toBe('context-doctor')
    expect(packet.excerpts).toHaveLength(6)
    expect(packet.excerpts?.every(({ text }) => text.length <= 600)).toBe(true)
    const markdown = readFileSync(result.path, 'utf8')
    expect(markdown).toContain('Recent conversation excerpts')
    expect(markdown).not.toContain('fixture-2')
  })
  it('builds a local handoff for a read-only history preview without creating a chat', async () => {
    const source = relaySourceFromHistory({
      entry: { key: 'alpha:preview', nativeId: 'preview', profileId: 'alpha', kind: 'claude',
        title: 'Preview', cwd: null, createdAt: 1, updatedAt: 2 },
      messages: [
        { role: 'user', text: 'Continue the previewed task', at: 1 },
        { role: 'assistant', text: 'Previewed progress', at: 2, endAt: 2, model: 'fixture-model',
          activity: [], thinking: '', outputs: [] }
      ],
      notice: null
    })
    const result = await buildThreadRelay(source, to, 'manual', userData)
    const target = await resolveRelayPath(null, result.ref.packetPath, userData)
    expect(await readRelayPacket(target.path)).toMatchObject({
      goal: 'Continue the previewed task', from: { ...from, actualModel: 'fixture-model' },
      excerpts: [{ role: 'user' }, { role: 'assistant', text: 'Previewed progress' }]
    })
    expect(readdirSync(userData)).toEqual(['.agentswitch'])
  })

})
