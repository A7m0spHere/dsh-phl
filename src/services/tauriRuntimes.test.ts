import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listNodeRuntimeCatalog: vi.fn(),
  listInstalledRuntimes: vi.fn(),
  runtimesDiskUsage: vi.fn(),
  systemNodeVersion: vi.fn(),
  downloadNodeRuntime: vi.fn(), cancelTransfer: vi.fn(),
}))
vi.mock('@/lib/desktop', () => ({
  NODE_DIST_MIRROR: 'https://cdn.npmmirror.com/binaries/node',
  NODE_DIST_OFFICIAL: 'https://nodejs.org/dist',
  listNodeRuntimeCatalog: mocks.listNodeRuntimeCatalog,
  listInstalledRuntimes: mocks.listInstalledRuntimes,
  runtimesDiskUsage: mocks.runtimesDiskUsage,
  systemNodeVersion: mocks.systemNodeVersion,
  downloadNodeRuntime: mocks.downloadNodeRuntime, cancelTransfer: mocks.cancelTransfer,
}))
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ source: 'official', customSource: '', keepArchives: false }) },
}))

import { Cancelled, InstalledScanError } from './repository'
import { tauriRuntimeOverrides } from './tauriRuntimes'

const catalogMeta = (major: number) => ({
  id: `node-${major}`,
  major,
  version: `${major}.0.0`,
  lts: true,
})

beforeEach(() => {
  vi.resetAllMocks()
  mocks.listNodeRuntimeCatalog.mockResolvedValue([catalogMeta(22), catalogMeta(20)])
  mocks.listInstalledRuntimes.mockResolvedValue([
    { name: 'node-22', installedAt: '2026-09-02', version: '22.5.1' },
  ])
  mocks.runtimesDiskUsage.mockResolvedValue({ 'node-22': 1234 })
  mocks.systemNodeVersion.mockResolvedValue(null)
})

describe('listRuntimes failure paths', () => {
  it('still lists installed runtimes when the catalog is unavailable', async () => {
    mocks.listNodeRuntimeCatalog.mockRejectedValue(new Error('网络不可达'))
    const runtimes = await tauriRuntimeOverrides.listRuntimes()
    expect(runtimes.map((r) => [r.id, r.state.kind])).toEqual([['node-22', 'installed']])
  })

  it('fails loudly on an installed-scan error instead of offering installed items as installable', async () => {
    mocks.listInstalledRuntimes.mockRejectedValue(new Error('[permission] 数据目录不可读'))
    await expect(tauriRuntimeOverrides.listRuntimes()).rejects.toBeInstanceOf(InstalledScanError)
  })

  it('degrades disk usage to zero without failing the list (size is display-only)', async () => {
    mocks.runtimesDiskUsage.mockRejectedValue(new Error('volume busy'))
    const runtimes = await tauriRuntimeOverrides.listRuntimes()
    expect(runtimes.find((r) => r.id === 'node-22')?.size).toBe(0)
    expect(runtimes.find((r) => r.id === 'node-22')?.state.kind).toBe('installed')
  })

  it('treats an empty local scan as genuinely no installations', async () => {
    mocks.listInstalledRuntimes.mockResolvedValue([])
    const runtimes = await tauriRuntimeOverrides.listRuntimes()
    expect(runtimes.map((r) => [r.id, r.state.kind])).toEqual([
      ['node-22', 'available'],
      ['node-20', 'available'],
    ])
  })

  it('keeps the verified system Node path alongside its version', async () => {
    mocks.systemNodeVersion.mockResolvedValue({
      path: '/opt/homebrew/Cellar/node/26.0.0/bin/node',
      version: '26.0.0',
    })
    const runtimes = await tauriRuntimeOverrides.listRuntimes()
    expect(runtimes.find((r) => r.id === 'node-system')).toMatchObject({
      version: '26.0.0',
      path: '/opt/homebrew/Cellar/node/26.0.0/bin/node',
    })
  })
})

it('PHL 复核 · 取消请求和安装失败同时返回时，应保留真实错误', async () => {
  const controller = new AbortController()
  const failure = new Error('写入运行时目录失败')
  mocks.downloadNodeRuntime.mockImplementationOnce(async () => {
    controller.abort()
    throw failure
  })
  const [runtime] = await tauriRuntimeOverrides.listRuntimes()
  await expect(tauriRuntimeOverrides.installRuntime(runtime, vi.fn(), controller.signal))
    .rejects.toThrow(failure.message)
})

it('后端明确取消才返回 Cancelled，安装已提交则保留成功结果', async () => {
  const [runtime] = await tauriRuntimeOverrides.listRuntimes()
  const start = (signal: AbortSignal) => tauriRuntimeOverrides.installRuntime(runtime, vi.fn(), signal)
  const first = new AbortController()
  mocks.downloadNodeRuntime.mockRejectedValueOnce('cancelled')
  await expect(start(first.signal)).rejects.toBeInstanceOf(Cancelled)
  first.abort()
  expect(mocks.cancelTransfer).not.toHaveBeenCalled()

  const second = new AbortController()
  mocks.downloadNodeRuntime.mockImplementationOnce(async () => { second.abort() })
  await expect(start(second.signal)).resolves.toBeUndefined()
  const [oldCall, newCall] = mocks.downloadNodeRuntime.mock.calls
  expect(newCall[0].transferId).not.toBe(oldCall[0].transferId)
  expect(mocks.cancelTransfer).toHaveBeenCalledExactlyOnceWith(newCall[0].transferId)
})
