import { beforeEach, expect, it, vi } from 'vitest'
import type { InstanceDraft } from '@/types'
import { Cancelled } from './repository'
import { tauriInstanceOverrides } from './tauriInstances'

const mocks = vi.hoisted(() => ({
  createInstanceDir: vi.fn(),
  deleteInstanceDir: vi.fn(),
}))
vi.mock('@/lib/desktop', () => mocks)

const draft: InstanceDraft = {
  name: 'Tauri create fixture', note: '', kind: 'sandbox', hue: 0, versionId: 'dsh-0.2.0',
  runtimeId: 'node-system', templateId: 'blank', port: 3080, autoPort: true, copyFromId: null,
  apiInheritance: 'default',
}

beforeEach(() => vi.resetAllMocks())

it.each([false, true])('handles a cancel after IPC commits with keepCommittedOnCancel=%s', async (keepCommitted) => {
  const abort = new AbortController()
  let finish!: () => void
  mocks.createInstanceDir.mockImplementation((manifest) => new Promise((resolve) => {
    finish = () => resolve({ ...manifest, plugins: [], snapshots: [] })
  }))
  const create = tauriInstanceOverrides.createInstance(draft, undefined, vi.fn(), abort.signal, keepCommitted)
  const [{ id }] = mocks.createInstanceDir.mock.calls[0]
  abort.abort()
  finish()
  if (keepCommitted) {
    await expect(create).resolves.toMatchObject({ id })
    expect(mocks.deleteInstanceDir).not.toHaveBeenCalled()
  } else {
    await expect(create).rejects.toBeInstanceOf(Cancelled)
    expect(mocks.deleteInstanceDir).toHaveBeenCalledWith(id)
  }
})
