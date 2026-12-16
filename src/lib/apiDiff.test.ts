import { expect, it } from 'vitest'
import { classifyInstance, planAdoption } from './apiDiff'
import type { ApiConfig, ApiModelRef } from '@/types'
import synced from './fixtures/synced-provider-models.json'

const binding = { inheritance: 'default' as const, providerIds: [] }
function config(...models: ApiModelRef[]): ApiConfig {
  return {
    version: 1, updatedAt: '',
    providers: [{ id: 'test', name: 'test', kind: 'custom', apiKeyEnv: 'TEST_KEY', enabled: true, models }],
  }
}

const [extra, managed] = synced
const library = config(managed)

it('treats a synced provider with extra instance models as clean', () => {
  for (const live of [config(...synced), config(managed, extra)]) {
    expect(classifyInstance(binding, library, live)[0]).toMatchObject({
      state: 'matched', diff: [], localModelIds: ['user-extra'],
    })
    expect(planAdoption(binding, library, live).update).toEqual([])
  }
})

it('detects edits and deletions without adopting unrelated instance models', () => {
  for (const models of [[], [{ ...managed, maxTokens: 512 }]]) {
    const live = config(extra, ...models)
    expect(classifyInstance(binding, library, live)[0]).toMatchObject({
      state: 'modified', diff: ['模型清单'], localModelIds: ['user-extra'],
    })
    expect(planAdoption(binding, library, live).update[0].patch.models).toEqual(models)
  }
})

it('does not confuse a duplicate managed ID with an extra model', () => {
  const live = config(managed, managed)
  expect(classifyInstance(binding, library, live)[0]).toMatchObject({
    state: 'modified', diff: ['模型清单'], localModelIds: [],
  })
})
