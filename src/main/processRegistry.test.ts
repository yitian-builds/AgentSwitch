import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActiveProcEntry } from '@shared/types'
import { ProcessRegistry } from './processRegistry'

const startedAt = 1_800_000_000_500
const entry: ActiveProcEntry = {
  pid: 2468, pgid: 2468, threadId: 'thread', stepId: 'step',
  profileKind: 'codex', startedAt, commandHint: 'codex'
}
const leader = { pid: entry.pid, pgid: entry.pgid, startedAt: startedAt - 500, command: '/usr/bin/node /opt/bin/codex.js exec' }
let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentswitch-procs-'))
  file = join(dir, 'active-procs.json')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('ProcessRegistry', () => {
  it('registers and unregisters via private atomic files', () => {
    const registry = new ProcessRegistry(dir)
    registry.register(entry)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([entry])
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['active-procs.json'])
    registry.unregister(entry)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
  })

  it('reaps a leftover group even when TERM removes its leader before the child', async () => {
    const worker = { ...leader, pid: leader.pid + 1, command: '/bin/sh worker.sh' }
    writeFileSync(file, JSON.stringify([entry]))
    const signal = vi.fn((target: number, sig: NodeJS.Signals | 0) => target > 0 || sig !== 0)
    const inspect = vi.fn().mockResolvedValueOnce([leader, worker]).mockResolvedValueOnce([worker])
    await new ProcessRegistry(dir, { inspect, signal, wait: async () => {} }).reapOrphans()
    expect(signal.mock.calls).toEqual([[entry.pid, 0], [-entry.pgid, 'SIGTERM'], [-entry.pgid, 'SIGKILL'], [-entry.pgid, 0]])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
  })

  it('skips a dead PID, a reused PID, a mismatched group and a command that only mentions the engine as an argument', async () => {
    const other = { ...entry, pid: 950, pgid: 950 }
    const reused = { ...entry, pid: 951, pgid: 951 }
    const wrongGroup = { ...entry, pid: 952, pgid: 952 }
    writeFileSync(file, JSON.stringify([entry, other, reused, wrongGroup]))
    const signal = vi.fn(() => true)
    const inspect = async () => [
      { ...leader, pid: other.pid, pgid: other.pgid, command: 'node /tmp/unrelated.js codex' },
      { ...leader, pid: reused.pid, pgid: reused.pgid, startedAt: startedAt + 10_000 },
      { ...leader, pid: wrongGroup.pid, pgid: 600 }
    ]
    await new ProcessRegistry(dir, { inspect, signal }).reapOrphans()
    expect(signal).not.toHaveBeenCalled()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
  })

  it('matches a trusted binary path containing spaces and skips escalation after PID reuse', async () => {
    const commandHint = '/private/Application Support/bin/codex'
    writeFileSync(file, JSON.stringify([{ ...entry, commandHint }]))
    const signal = vi.fn(() => true)
    const inspect = vi.fn().mockResolvedValueOnce([{ ...leader, command: commandHint + ' exec' }])
      .mockResolvedValueOnce([{ ...leader, startedAt: startedAt + 5000 }])
    await new ProcessRegistry(dir, { inspect, signal, wait: async () => {} }).reapOrphans()
    expect(signal.mock.calls).toEqual([[entry.pid, 0], [-entry.pgid, 'SIGTERM']])
  })

  it('clears a damaged file without inspecting or signaling processes', async () => {
    writeFileSync(file, '{')
    const inspect = vi.fn(async () => [])
    const signal = vi.fn(() => true)
    await new ProcessRegistry(dir, { inspect, signal }).reapOrphans()
    expect(inspect).not.toHaveBeenCalled()
    expect(signal).not.toHaveBeenCalled()
    expect(readFileSync(file, 'utf8')).toBe('[]')
  })

  it('keeps a live group registered until its termination completes', async () => {
    let alive = true
    const signal = vi.fn((_pid: number, sig: NodeJS.Signals | 0) => {
      if (sig === 'SIGKILL') alive = false
      return sig === 0 ? alive : true
    })
    const registry = new ProcessRegistry(dir, { signal, wait: async () => {} })
    const group = registry.track(entry, 100)
    group.stop()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([entry])
    await registry.drain()
    expect(signal).toHaveBeenCalledWith(-entry.pgid, 'SIGKILL')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
  })
})
