import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { ModelList } from '@shared/types'
import { applyUpdatedModelList, forgetAccountModels, getModelList, reloadAccountModels } from './models'

const listMock = vi.fn<(id: string, refresh: boolean) => Promise<ModelList>>()

beforeEach(() => {
  listMock.mockReset()
  forgetAccountModels('p1')
  ;(globalThis as unknown as { window: unknown }).window = {
    agentswitch: {
      models: {
        list: listMock
      }
    }
  }
})

describe('renderer state/models SWR hot-sync', () => {
  it('replaces cached model list atomically when non-empty list arrives and ignores empty lists', () => {
    const initial: ModelList = {
      profileId: 'p1',
      models: [{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', group: 'main' }],
      source: 'cache',
      fetchedAt: 1000
    }
    applyUpdatedModelList(initial)
    expect(getModelList('p1')?.models).toHaveLength(1)

    // Empty broadcast must NOT wipe the valid cached list
    applyUpdatedModelList({ profileId: 'p1', models: [], source: 'command', fetchedAt: 2000 })
    expect(getModelList('p1')?.models).toEqual(initial.models)

    // Non-empty live broadcast replaces it atomically
    const updated: ModelList = {
      profileId: 'p1',
      models: [
        { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', group: 'main' },
        { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', group: 'main' }
      ],
      source: 'command',
      fetchedAt: 3000
    }
    applyUpdatedModelList(updated)
    expect(getModelList('p1')?.models).toHaveLength(2)
  })

  it('preserves existing cached models when reloadAccountModels fails or returns empty', async () => {
    const initial: ModelList = {
      profileId: 'p1',
      models: [{ id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', group: 'main' }],
      source: 'cache',
      fetchedAt: 1000
    }
    applyUpdatedModelList(initial)

    listMock.mockRejectedValueOnce(new Error('offline'))
    await reloadAccountModels('p1')
    expect(getModelList('p1')?.models).toEqual(initial.models)

    listMock.mockResolvedValueOnce({ profileId: 'p1', models: [], source: 'command', fetchedAt: 2000 })
    await reloadAccountModels('p1')
    expect(getModelList('p1')?.models).toEqual(initial.models)
  })
})
