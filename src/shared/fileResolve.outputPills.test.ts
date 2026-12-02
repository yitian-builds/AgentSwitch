import { describe, expect, it } from 'vitest'
import type { OutputFileRef } from './chat'
import { prepareOutputFilePills } from './fileResolve'

describe('prepareOutputFilePills', () => {
  it('deduplicates repeated references pointing to the same normalized path', () => {
    const files: OutputFileRef[] = [
      { path: '/repo/src/app.ts', name: 'app.ts', relativePath: 'src/app.ts', source: 'workspace-file' },
      { path: '/repo/src/./app.ts', name: 'app.ts', relativePath: 'src/app.ts', source: 'workspace-file' },
      { path: '/repo/src/utils/../app.ts', name: 'app.ts', source: 'chat-attachment' },
      { path: '/repo/src/other.ts', name: 'other.ts', relativePath: 'src/other.ts', source: 'workspace-file' }
    ]
    const pills = prepareOutputFilePills(files, '/repo')
    expect(pills).toHaveLength(2)
    expect(pills.map((p) => p.label)).toEqual(['app.ts', 'other.ts'])
    expect(pills[0].tooltipPath).toBe('src/app.ts')
  })

  it('disambiguates same-name files from different directories using the shortest parent prefix', () => {
    const files: OutputFileRef[] = [
      { path: '/repo/dirA/tuning.json', name: 'tuning.json', relativePath: 'dirA/tuning.json', source: 'workspace-file' },
      { path: '/repo/dirB/tuning.json', name: 'tuning.json', relativePath: 'dirB/tuning.json', source: 'workspace-file' },
      { path: '/repo/README.md', name: 'README.md', relativePath: 'README.md', source: 'workspace-file' }
    ]
    const pills = prepareOutputFilePills(files, '/repo')
    expect(pills.map((p) => p.label)).toEqual([
      'dirA/tuning.json',
      'dirB/tuning.json',
      'README.md'
    ])
    expect(pills[0].tooltipPath).toBe('dirA/tuning.json')
    expect(pills[1].tooltipPath).toBe('dirB/tuning.json')
  })

  it('expands parent segments when immediate parent names also collide', () => {
    const files: OutputFileRef[] = [
      { path: '/repo/packages/web/src/index.ts', name: 'index.ts', relativePath: 'packages/web/src/index.ts', source: 'workspace-file' },
      { path: '/repo/packages/api/src/index.ts', name: 'index.ts', relativePath: 'packages/api/src/index.ts', source: 'workspace-file' }
    ]
    const pills = prepareOutputFilePills(files, '/repo')
    expect(pills.map((p) => p.label)).toEqual([
      'web/src/index.ts',
      'api/src/index.ts'
    ])
  })
})
