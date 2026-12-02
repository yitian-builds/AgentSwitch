import { describe, expect, it } from 'vitest'
import { detectEditorLanguage } from '@shared/editor'
import { getCachedCodeMirrorLanguage, loadCodeMirrorLanguage } from './codeEditorLanguages'

describe('loadCodeMirrorLanguage', () => {
  it('lazily loads and caches language extensions for supported code and config languages', async () => {
    const supported = [
      'src/app.ts',
      'src/App.tsx',
      'src/index.js',
      'src/Button.jsx',
      'package.json',
      'README.md',
      'index.html',
      'styles.css',
      'script.py',
      'main.rs',
      'main.go',
      'App.java',
      'main.cpp',
      'query.sql',
      'config.xml',
      'ci.yaml'
    ]
    await Promise.all(
      supported.map(async (file) => {
        const lang = detectEditorLanguage(file)
        const ext = await loadCodeMirrorLanguage(lang)
        expect(Array.isArray(ext) && ext.length === 0).toBe(false)
        expect(getCachedCodeMirrorLanguage(lang)).toBe(ext)
      })
    )
  }, 15_000)

  it('gracefully falls back to empty extension for plaintext and unmapped languages', async () => {
    expect(await loadCodeMirrorLanguage('plaintext')).toEqual([])
    expect(await loadCodeMirrorLanguage(detectEditorLanguage('.gitignore'))).toEqual([])
    expect(await loadCodeMirrorLanguage(detectEditorLanguage('notes.txt'))).toEqual([])
    expect(await loadCodeMirrorLanguage('unknown-lang')).toEqual([])
  })
})
