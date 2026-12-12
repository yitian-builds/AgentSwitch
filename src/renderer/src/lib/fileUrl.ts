/** `agentswitch-file://f/<base64url(abs path)>` — served read-only by the main process (images in allowed project folders). */
export function fileUrl(abs: string): string {
  const bytes = new TextEncoder().encode(abs)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return 'agentswitch-file://f/' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Links saved in the AgentMux era (`agentmux-file://`) -> the current protocol; null for anything else. */
export const upgradeFileUrl = (src: string): string | null => (/^agentmux-file:\/\//i.test(src) ? 'agentswitch-file://' + src.slice('agentmux-file://'.length) : /^agentswitch-file:\/\//i.test(src) ? src : null)

const join = (base: string, rel: string): string => {
  const parts = base.replace(/\/+$/, '').split('/')
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.join('/') || '/'
}

/** Absolute local path for a markdown src (relative to baseDir, absolute, ~ or file://); null for remote/data URLs. */
export function localPath(src: string, baseDir: string | null, home: string | null): string | null {
  if (/^(https?:|data:|agentswitch-file:|agentmux-file:|blob:)/i.test(src)) return null
  let p = src.replace(/[?#].*$/, '')
  try {
    p = decodeURI(p)
  } catch {
    /* keep raw */
  }
  if (p.startsWith('file://localhost/')) p = p.slice(16)
  else if (p.startsWith('file://')) p = p.slice(7)
  if (p.startsWith('~/') && home) return join(home, p.slice(2))
  if (p.startsWith('/')) return p
  return baseDir ? join(baseDir, p) : null
}

export const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|heic|heif|avif|bmp)$/i
export const VIDEO_RE = /\.(mp4|mov|m4v|webm)$/i
export const isImagePath = (p?: string | null): boolean => !!p && IMAGE_RE.test(p.replace(/[?#].*$/, ''))
export const isVideoPath = (p?: string | null): boolean => !!p && VIDEO_RE.test(p.replace(/[?#].*$/, ''))
export const isMediaPath = (p?: string | null): boolean => isImagePath(p) || isVideoPath(p)
export const baseName = (p: string): string => p.split('/').filter(Boolean).pop() ?? p
