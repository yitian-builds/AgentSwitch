import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TranscriptEntry } from '@shared/transcript'
import type { ProfileKind } from '@shared/types'
import { findOnPath } from './shellEnv'
import { resolveBundledRuntime } from './runtime'
import { THREAD_HISTORY_FORMAT, threadTools } from './threadHistoryTools'

export interface ThreadHistoryConfig {
  command: string
  args: string[]
  env: { ELECTRON_RUN_AS_NODE?: '1'; NODE_OPTIONS?: string; AGENTSWITCH_HISTORY_OWNER_PID: string }
}

export const HISTORY_SERVER_NODE_OPTIONS = '--max-old-space-size=192'

function historyConfig(path: string, threadId: string, refresh = false): ThreadHistoryConfig {
  const bundledServer = join(__dirname, 'threadHistoryServer.js')
  const unpackedServer = bundledServer.replace(/app\.asar(?=[/\\])/, 'app.asar.unpacked')
  const usableServer = unpackedServer === bundledServer || existsSync(unpackedServer)
  const node = usableServer ? resolveBundledRuntime()?.nodePath ?? findOnPath('node') : null
  return {
    command: node ?? process.execPath,
    args: [node ? unpackedServer : bundledServer, path, threadId, ...(refresh ? ['--refresh'] : [])],
    // One server runs per CLI per turn; a small heap cap keeps a huge transcript from ballooning it.
    env: { ...(node ? {} : { ELECTRON_RUN_AS_NODE: '1' }), NODE_OPTIONS: HISTORY_SERVER_NODE_OPTIONS, AGENTSWITCH_HISTORY_OWNER_PID: String(process.pid) }
  }
}

export async function createThreadHistory(threadId: string, messages: TranscriptEntry[]) {
  const dir = await mkdtemp(join(tmpdir(), 'agentswitch-history-'))
  const dispose = () => rm(dir, { recursive: true, force: true })
  const path = join(dir, 'history.json')
  try {
    // Use the exact history behind the prompt, including any merged CLI messages and unsaved UI edits.
    await writeFile(path, JSON.stringify({ format: THREAD_HISTORY_FORMAT, id: threadId, messages }), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    await dispose()
    throw error
  }
  return { config: historyConfig(path, threadId), dispose }
}

let persistentRoot: string | undefined
const pathKey = (id: string): string => createHash('sha256').update(id, 'utf16le').digest('hex')

/** A native ACP session keeps its MCP arguments across turns and process restarts. */
export async function upsertPersistentThreadHistory(accountId: string, threadId: string, messages: TranscriptEntry[]): Promise<ThreadHistoryConfig> {
  persistentRoot ??= mkdtempSync(join(tmpdir(), 'agentswitch-acp-history-'))
  const dir = join(persistentRoot, pathKey(threadId), pathKey(accountId))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'history.json')
  const temp = join(dir, `history-${randomUUID()}.tmp`)
  try {
    await writeFile(temp, JSON.stringify({ format: THREAD_HISTORY_FORMAT, id: threadId, messages }), { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
  return historyConfig(path, threadId, true)
}

export function removePersistentThreadHistory(threadId: string): void {
  if (persistentRoot) rmSync(join(persistentRoot, pathKey(threadId)), { recursive: true, force: true })
}

export function cleanupAllPersistentThreadHistory(): void {
  if (!persistentRoot) return
  rmSync(persistentRoot, { recursive: true, force: true })
  persistentRoot = undefined
}

export function threadHistoryArgs(kind: ProfileKind, config?: ThreadHistoryConfig, bypassPermissions = false): string[] {
  if (!config) return []
  if (kind === 'claude') {
    const allowed = threadTools.map(({ name }) => `mcp__agentswitch__${name}`)
    return [
      '--mcp-config', JSON.stringify({ mcpServers: { agentswitch: config } }),
      ...(bypassPermissions ? [] : ['--allowedTools', allowed.join(',')])
    ]
  }
  if (kind === 'codex') {
    const key = 'mcp_servers.agentswitch'
    return [
      '-c', `${key}.command=${JSON.stringify(config.command)}`,
      '-c', `${key}.args=${JSON.stringify(config.args)}`,
      ...Object.entries(config.env).flatMap(([name, value]) => ['-c', `${key}.env.${name}=${JSON.stringify(value)}`]),
      '-c', `${key}.enabled=true`
    ]
  }
  return []
}
