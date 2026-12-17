import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TrialOutcome, TrialRequest } from '@/lib/desktop'
import { Cancelled } from './repository'
import { tauriEnvironmentOverrides } from './tauriEnvironment'

const mocks = vi.hoisted(() => ({ createTrial: vi.fn(), cancelTransfer: vi.fn() }))
vi.mock('@/lib/desktop', () => mocks)

const req: TrialRequest = {
  sourceId: 'daily', targetVersion: '0.3.0-rc.2', targetRuntimeId: 'node-24',
  name: '试用', scope: 'config', workspace: 'fresh',
  planId: 'plan', targetId: 'trial', sourceFingerprint: 'source',
}

function pendingCreate() {
  const controller = new AbortController()
  let resolve!: (outcome: Pick<TrialOutcome, 'committed' | 'notes'>) => void
  let reject!: (reason: string) => void
  mocks.createTrial.mockReturnValue(new Promise((ok, no) => { resolve = ok; reject = no }))
  const result = tauriEnvironmentOverrides.createTrial(req, vi.fn(), controller.signal)
  controller.abort()
  expect(mocks.cancelTransfer).toHaveBeenCalledExactlyOnceWith(mocks.createTrial.mock.calls[0]?.[0])
  return { result, resolve, reject }
}

beforeEach(() => vi.resetAllMocks())

describe('cancelling trial creation', () => {
  it('returns the committed copy if cancellation only stopped the remaining checks', async () => {
    const { result, resolve } = pendingCreate()
    const committed = { committed: true, notes: ['副本已创建，后续检查已取消'] }
    resolve(committed)
    await expect(result).resolves.toEqual(committed)
  })

  it('only reports cancellation when the backend returns its cancellation signal', async () => {
    const { result, reject } = pendingCreate()
    reject('cancelled')
    await expect(result).rejects.toBeInstanceOf(Cancelled)
  })

  it('does not hide an actual backend failure behind a cancellation request', async () => {
    const { result, reject } = pendingCreate()
    reject('无法确认提交结果')
    await expect(result).rejects.toThrow('无法确认提交结果')
  })
})
