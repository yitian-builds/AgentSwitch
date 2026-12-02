import type { Extension } from '@codemirror/state'

const cache = new Map<string, Extension>()

/** Synchronously returns a previously loaded language extension, or `[]` if not yet cached. */
export function getCachedCodeMirrorLanguage(language: string): Extension {
  return cache.get(language) ?? []
}

/**
 * Lazily loads the CodeMirror 6 language extension for a canonical language id from
 * `detectEditorLanguage`, keeping all 12 grammar packages out of the initial bundle.
 */
export async function loadCodeMirrorLanguage(language: string): Promise<Extension> {
  const hit = cache.get(language)
  if (hit) return hit

  let ext: Extension = []
  switch (language) {
    case 'typescript':
      ext = (await import('@codemirror/lang-javascript')).javascript({ typescript: true })
      break
    case 'tsx':
      ext = (await import('@codemirror/lang-javascript')).javascript({ typescript: true, jsx: true })
      break
    case 'javascript':
      ext = (await import('@codemirror/lang-javascript')).javascript()
      break
    case 'jsx':
      ext = (await import('@codemirror/lang-javascript')).javascript({ jsx: true })
      break
    case 'json':
      ext = (await import('@codemirror/lang-json')).json()
      break
    case 'markdown':
      ext = (await import('@codemirror/lang-markdown')).markdown()
      break
    case 'html':
    case 'vue':
    case 'svelte':
      ext = (await import('@codemirror/lang-html')).html()
      break
    case 'css':
    case 'scss':
    case 'sass':
    case 'less':
      ext = (await import('@codemirror/lang-css')).css()
      break
    case 'python':
      ext = (await import('@codemirror/lang-python')).python()
      break
    case 'rust':
      ext = (await import('@codemirror/lang-rust')).rust()
      break
    case 'go':
      ext = (await import('@codemirror/lang-go')).go()
      break
    case 'java':
    case 'kotlin':
      ext = (await import('@codemirror/lang-java')).java()
      break
    case 'c':
    case 'cpp':
      ext = (await import('@codemirror/lang-cpp')).cpp()
      break
    case 'sql':
      ext = (await import('@codemirror/lang-sql')).sql()
      break
    case 'xml':
      ext = (await import('@codemirror/lang-xml')).xml()
      break
    case 'yaml':
      ext = (await import('@codemirror/lang-yaml')).yaml()
      break
    default:
      return []
  }

  cache.set(language, ext)
  return ext
}
