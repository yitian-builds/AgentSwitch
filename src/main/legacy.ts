import { app } from 'electron'
import { cp, access, mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * AgentSwitch was called AgentMux. Everything here keeps data from that name working:
 * the old userData folder, the old project run folder and the old image protocol.
 */

/**
 * Development / testing: AGENTSWITCH_USER_DATA points userData at a scratch folder (with
 * AGENTSWITCH_HOME this simulates a brand-new Mac). No AgentMux migration happens then.
 */
const testUserData = process.env.AGENTSWITCH_USER_DATA
if (testUserData) app.setPath('userData', testUserData)

/** userData of the AgentMux era (left in place after migration, never deleted). */
export const LEGACY_USER_DATA = join(app.getPath('appData'), 'agentmux')
/** Project run folder of the AgentMux era (old runs / outputs / handoffs stay readable). */
export const LEGACY_PROJECT_DIR = '.agentmux'
export const LEGACY_FILE_SCHEME = 'agentmux-file'

/** Chromium caches and per-process files: rebuilt on demand, never copied. */
const SKIP = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'GPUPersistentCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GraphiteDawnCache',
  'ShaderCache',
  'Crashpad',
  'blob_storage',
  'DevToolsActivePort',
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  // private workspaces stay where they are: CLI sessions are keyed by their path (see threadCwd)
  'workspaces',
  'usage-probe'
])

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false)
}

async function same(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([realpath(a).catch(() => a), realpath(b).catch(() => b)])
  return left.toLowerCase() === right.toLowerCase()
}

/**
 * One-time copy of the AgentMux userData (accounts, threads, chat history in Local Storage,
 * usage stats, quota and model caches) into the AgentSwitch userData. Runs before the app is
 * ready, only while the new folder has no config.json yet. The old folder is kept.
 */
export async function migrateUserData(): Promise<void> {
  if (testUserData) return
  const dst = app.getPath('userData')
  const src = LEGACY_USER_DATA
  if (await exists(join(dst, 'config.json')) || !await exists(join(src, 'config.json')) || await same(src, dst)) return
  try {
    await mkdir(dst, { recursive: true })
    // config.json last: an interrupted copy is retried on the next start.
    const names = (await readdir(src)).sort((a, b) => Number(a === 'config.json') - Number(b === 'config.json'))
    const temporary = await mkdtemp(join(dst, '.agentmux-migration-'))
    try {
      for (const name of names) {
        if (SKIP.has(name) || name.startsWith('Singleton')) continue
        const to = join(dst, name)
        if (await exists(to)) continue
        const copy = join(temporary, name)
        await cp(join(src, name), copy, { recursive: true, verbatimSymlinks: true })
        await rename(copy, to)
      }
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
    console.log(`[migrate] copied AgentMux data from ${src} to ${dst}`)
  } catch (e) {
    console.error('[migrate] userData migration failed', e)
  }
}
