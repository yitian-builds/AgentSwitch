import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Tool download caches that a dev build (electron / electron-builder) drops into `$HOME/Library/Caches`.
 * An isolated engine HOME (gemini, managed kiro) gets its own copy of each, which can easily reach
 * hundreds of MB per account. They are pure caches, so they are shared with the real HOME instead.
 */
export const SHARED_TOOL_CACHES = [
  { env: 'ELECTRON_CACHE', dir: 'electron' },
  { env: 'ELECTRON_BUILDER_CACHE', dir: 'electron-builder' }
] as const

/**
 * Env vars that point an isolated HOME's tool caches back at the real HOME's caches.
 * Returns nothing when HOME is not isolated, or a cache location is already configured.
 */
export function sharedToolCacheEnv(
  home: string | undefined,
  realHome: string,
  base: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  if (platform !== 'darwin' || !home || home === realHome) return {}
  const env: Record<string, string> = {}
  for (const { env: key, dir } of SHARED_TOOL_CACHES) {
    if (!base[key]) env[key] = join(realHome, 'Library', 'Caches', dir)
  }
  return env
}

/**
 * Deletes duplicated tool caches under every isolated `profiles/<id>/home/Library/Caches` (and the
 * managed Kiro HOME layout `profiles/<id>/Library/Caches`). Never follows symlinks. Returns the
 * removed paths.
 */
export async function pruneIsolatedHomeCaches(profilesRoot: string): Promise<string[]> {
  const removed: string[] = []
  const profiles = await readdir(profilesRoot, { withFileTypes: true }).catch(() => [])
  for (const entry of profiles) {
    if (!entry.isDirectory()) continue
    for (const home of [join(profilesRoot, entry.name, 'home'), join(profilesRoot, entry.name)]) {
      for (const { dir } of SHARED_TOOL_CACHES) {
        const target = join(home, 'Library', 'Caches', dir)
        const info = await lstat(target).catch(() => null)
        if (!info?.isDirectory() || info.isSymbolicLink()) continue
        try {
          await rm(target, { recursive: true, force: true })
          removed.push(target)
        } catch {
          /* A cache that is in use right now is retried on the next launch. */
        }
      }
    }
  }
  return removed
}
