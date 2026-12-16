import { beforeEach, expect, it, vi } from 'vitest'
import type { ApiConfig } from '@/types'

const mocks = vi.hoisted(() => ({
  instanceLiveSnapshot: vi.fn(), syncInstanceApi: vi.fn(),
  root: 'old-root', loadApiConfig: vi.fn(), saveApiConfig: vi.fn(), deleteProviderCredential: vi.fn(), importInstanceApi: vi.fn(), toast: vi.fn(), enrichModelMetadata: vi.fn(),
}))
vi.mock('@/lib/desktop', () => ({ isDesktop: true, ...mocks }))
vi.mock('@/services', () => ({ repository: { enrichModelMetadata: mocks.enrichModelMetadata } }))
vi.mock('./settingsStore', () => ({ useSettingsStore: { getState: () => ({ root: mocks.root }) } }))
vi.mock('./instanceStore', () => ({ useInstanceStore: { getState: () => ({ instances: [] }) } }))
vi.mock('./uiStore', () => ({ useUIStore: { getState: () => ({ toast: mocks.toast }) } }))
import { useApiConfigStore } from './apiConfigStore'

const config: ApiConfig = { version: 1, updatedAt: '', providers: [] }
beforeEach(() => {
  vi.resetAllMocks()
  mocks.root = 'old-root'
  useApiConfigStore.setState({ config, loaded: true, saving: false, enriching: false, snapshots: {} })
})

it('surfaces desktop read failures instead of replacing the library with browser data', async () => {
  mocks.loadApiConfig.mockRejectedValue(new Error('read denied'))
  await expect(useApiConfigStore.getState().load()).rejects.toThrow('read denied')
  expect(useApiConfigStore.getState().loaded).toBe(false)
  expect(useApiConfigStore.getState().config).toBeNull()
})

it('ignores a load response from a root that is no longer selected', async () => {
  let resolve!: (value: ApiConfig) => void
  mocks.loadApiConfig.mockReturnValue(new Promise<ApiConfig>((ok) => { resolve = ok }))
  const pending = useApiConfigStore.getState().load()
  mocks.root = 'new-root'
  resolve(config)
  await pending
  expect(useApiConfigStore.getState().config).toBeNull()
})

it('reports an import as failed if persisting it fails', async () => {
  mocks.importInstanceApi.mockResolvedValue(config)
  mocks.saveApiConfig.mockRejectedValue(new Error('disk full'))
  expect(await useApiConfigStore.getState().importFromInstance('test')).toBeNull()
})

it('clearCredential deletes in the store then reloads the stored-key flags in place', async () => {
  // The save flow never clears the store on an emptied form field, so this
  // action is the one path that removes a secret — it must delete first and
  // only then refresh, and a root switch mid-reload must not apply stale data.
  mocks.deleteProviderCredential.mockResolvedValue(undefined)
  const cleared: ApiConfig = {
    ...config,
    providers: [{ id: 'p1', name: 'p1', kind: 'custom', apiKeyEnv: 'P1_KEY', models: [], enabled: true }],
  }
  mocks.loadApiConfig.mockResolvedValue(cleared)
  await useApiConfigStore.getState().clearCredential('p1')
  expect(mocks.deleteProviderCredential).toHaveBeenCalledWith('p1')
  expect(useApiConfigStore.getState().config?.providers[0]).toEqual(cleared.providers[0])

  mocks.deleteProviderCredential.mockRejectedValue(new Error('store refused'))
  await expect(useApiConfigStore.getState().clearCredential('p1')).rejects.toThrow('store refused')
  expect(mocks.loadApiConfig).toHaveBeenCalledTimes(1)
})

it('queues a second API write behind the one in flight instead of dropping it', async () => {
  // The old behaviour rejected the second save outright, and the caller — a
  // form that closes without awaiting the result — lost the edit. Both writes
  // must reach the disk, in call order, each resolving with what it wrote.
  const written: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  mocks.saveApiConfig.mockImplementation(async (value: unknown) => {
    const cfg = value as ApiConfig
    written.push(cfg.updatedAt)
    if (written.length === 1) await gate
    return cfg
  })

  const first = useApiConfigStore.getState().save({ ...config, updatedAt: 'first' })
  const second = useApiConfigStore.getState().save({ ...config, updatedAt: 'second' })
  release()
  expect((await first)?.updatedAt).toBe('first')
  expect((await second)?.updatedAt).toBe('second')
  expect(written).toEqual(['first', 'second'])
  expect(useApiConfigStore.getState().pendingSaves).toBe(0)
})

const library: ApiConfig = { version: 1, updatedAt: '', providers: [{ id: 'p', name: 'openai', kind: 'custom', enabled: true, apiKeyEnv: 'KEY', models: [{ id: 'gpt', contextWindow: 123 }] }] }
const batch = { catalogStatus: 'fresh', results: [{ model: { id: 'gpt', contextWindow: 123, maxTokens: 4096, metadataSources: { maxTokens: 'models.dev' } }, matched: true, changed: true, ambiguous: false }] }

it('global enrichment uses provider names and saves the enriched library without syncing instances', async () => {
  useApiConfigStore.setState({ config: library })
  mocks.enrichModelMetadata.mockResolvedValue(batch)
  mocks.saveApiConfig.mockImplementation(async (value) => value)
  await useApiConfigStore.getState().enrichMissingModels()
  expect(mocks.enrichModelMetadata).toHaveBeenCalledWith({ provider: 'openai', models: library.providers[0].models })
  expect(useApiConfigStore.getState().config?.providers[0].models[0]).toEqual(batch.results[0].model)
  expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('补全 1 个') }))
})

it.each(['edit', 'root'])('global enrichment discards stale responses after %s', async (change) => {
  useApiConfigStore.setState({ config: library })
  let resolve!: (value: typeof batch) => void
  mocks.enrichModelMetadata.mockReturnValue(new Promise((ok) => { resolve = ok }))
  const pending = useApiConfigStore.getState().enrichMissingModels()
  if (change === 'root') mocks.root = 'new-root'
  else useApiConfigStore.setState({ config: { ...library, providers: [] } })
  resolve(batch)
  await pending
  expect(mocks.saveApiConfig).not.toHaveBeenCalled()
  expect(useApiConfigStore.getState().enriching).toBe(false)
})

it('failed enrichment never writes a partial library', async () => {
  useApiConfigStore.setState({ config: library })
  mocks.enrichModelMetadata.mockRejectedValue(new Error('IPC unavailable'))
  await useApiConfigStore.getState().enrichMissingModels()
  expect(mocks.saveApiConfig).not.toHaveBeenCalled()
  expect(useApiConfigStore.getState().config).toBe(library)
  expect(useApiConfigStore.getState().enriching).toBe(false)
})

it('invalidates a previously clean snapshot on read failure before bulk sync', async () => {
  const binding = { inheritance: 'default' as const, providerIds: [] }
  mocks.instanceLiveSnapshot.mockResolvedValueOnce({ revision: 'old', localChanges: false })
  const store = useApiConfigStore.getState()
  await store.refreshSnapshots({ a: binding })
  expect(useApiConfigStore.getState().snapshots.a.revision).toBe('old')
  mocks.instanceLiveSnapshot.mockRejectedValueOnce(new Error('unreadable'))
  await store.refreshSnapshots({ a: binding })
  expect(useApiConfigStore.getState().snapshots.a).toBeUndefined()
  expect(await store.syncInstance('a', binding)).toBeNull()
  expect(mocks.syncInstanceApi).not.toHaveBeenCalled()
})
