import { watch as fsWatch, type FSWatcher } from 'node:fs'
import { resolve } from 'node:path'
import { git, gitWorktree } from './gitOps'

/**
 * Notices Git operations done outside the app (a terminal `git switch`, a commit from an IDE,
 * a fetch) so the branch badge, changes panel and PR entry points refresh without a reload.
 *
 * Only Git metadata is watched — never the working tree — so the cost is a few non-recursive
 * FSEvents subscriptions plus one recursive one on `refs/`. Status reads use
 * `--no-optional-locks`, so our own refresh never rewrites the index and cannot feed back here.
 */

export type GitMetaLocation = { root: string; gitDir: string; commonDir: string }

/** Files directly inside the git dir whose change means branch, HEAD, index or upstream moved. */
const META_NAMES = new Set([
  'HEAD', 'index', 'packed-refs', 'ORIG_HEAD', 'FETCH_HEAD', 'MERGE_HEAD',
  'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD'
])

export const GIT_META_DEBOUNCE_MS = 300
const INTERNAL_WRITE_QUIET_MS = 600

export function isGitMetaChange(filename: string | Buffer | null | undefined, inRefs: boolean): boolean {
  if (filename === null || filename === undefined) return true
  const name = String(filename).replace(/\\/g, '/')
  if (name.endsWith('.lock')) return false
  if (inRefs) return true
  return META_NAMES.has(name)
}

export async function resolveGitMeta(dir: string): Promise<GitMetaLocation | null> {
  const worktree = await gitWorktree(dir)
  if (!worktree) return null
  const [gitDir, common] = (await git(worktree.root, ['rev-parse', '--absolute-git-dir', '--git-common-dir']))
    .split('\n').map((line) => line.trim())
  if (!gitDir || !common) return null
  return { root: worktree.root, gitDir, commonDir: resolve(worktree.root, common) }
}

type Subscription = {
  dir: string
  location: GitMetaLocation | null
  watchers: FSWatcher[]
  timer?: NodeJS.Timeout
  quietUntil?: number
}

type WatchFactory = (path: string, options: { recursive?: boolean; persistent?: boolean },
  listener: (event: string, filename: string | Buffer | null) => void) => FSWatcher

export class GitMetaWatcher {
  private readonly subs = new Map<number, Subscription>()

  constructor(
    private readonly onChange: (root: string) => void,
    private readonly deps: {
      resolve?: (dir: string) => Promise<GitMetaLocation | null>
      watch?: WatchFactory
      debounceMs?: number
    } = {}
  ) {}

  /** One subscription per window (`owner` = webContents id); a new dir replaces the old one. */
  async watch(owner: number, dir: string | null): Promise<void> {
    const current = this.subs.get(owner)
    if (current && current.dir === dir) return
    this.unwatch(owner)
    if (!dir) return
    const sub: Subscription = { dir, location: null, watchers: [] }
    this.subs.set(owner, sub)
    let location: GitMetaLocation | null
    try {
      location = await (this.deps.resolve ?? resolveGitMeta)(dir)
    } catch {
      location = null
    }
    // Replaced or cancelled while resolving.
    if (this.subs.get(owner) !== sub) return
    if (!location) {
      this.unwatch(owner)
      return
    }
    sub.location = location
    const factory = this.deps.watch ?? (fsWatch as unknown as WatchFactory)
    const add = (path: string, recursive: boolean, inRefs: boolean) => {
      try {
        const watcher = factory(path, { recursive, persistent: false }, (_event, filename) => {
          if (this.subs.get(owner) !== sub || !isGitMetaChange(filename, inRefs)) return
          if ((sub.quietUntil ?? 0) > Date.now()) return
          this.schedule(owner, sub, location.root)
        })
        watcher.on('error', () => watcher.close())
        sub.watchers.push(watcher)
      } catch {
        /* A missing refs dir (fresh repo) only loses that part of the signal. */
      }
    }
    add(location.gitDir, false, false)
    if (location.commonDir !== location.gitDir) add(location.commonDir, false, false)
    add(resolve(location.commonDir, 'refs'), true, true)
  }

  unwatch(owner: number): void {
    const sub = this.subs.get(owner)
    if (!sub) return
    this.subs.delete(owner)
    clearTimeout(sub.timer)
    for (const watcher of sub.watchers) watcher.close()
  }

  unwatchAll(): void {
    for (const owner of [...this.subs.keys()]) this.unwatch(owner)
  }

  /** The caller broadcasts the write immediately. Ignore queued and late filesystem echoes. */
  noteInternalWrite(root: string): void {
    const quietUntil = Date.now() + INTERNAL_WRITE_QUIET_MS
    for (const sub of this.subs.values()) {
      if (sub.location?.root !== root) continue
      sub.quietUntil = quietUntil
      clearTimeout(sub.timer)
      sub.timer = undefined
    }
  }

  private schedule(owner: number, sub: Subscription, root: string): void {
    clearTimeout(sub.timer)
    sub.timer = setTimeout(() => {
      if (this.subs.get(owner) !== sub) return
      // The broadcast reaches every window, including other subscribers to this worktree.
      for (const watching of this.subs.values()) {
        if (watching.location?.root !== root) continue
        clearTimeout(watching.timer)
        watching.timer = undefined
      }
      this.onChange(root)
    }, this.deps.debounceMs ?? GIT_META_DEBOUNCE_MS)
  }
}
