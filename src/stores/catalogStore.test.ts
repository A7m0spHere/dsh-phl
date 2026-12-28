import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pluginSeed } from '@/data/plugins'
import type { InstalledPlugin } from '@/types'
import { uninstallPluginTransferId } from '@/lib/pluginIdentity'

const installPluginMock = vi.hoisted(() => vi.fn())
const latest = vi.hoisted(() => vi.fn())
const toggled = vi.hoisted(() => vi.fn())
const uninstalled = vi.hoisted(() => vi.fn())
const updateInstance = vi.hoisted(() => vi.fn())
const installed = vi.hoisted(() => ({ current: [] as InstalledPlugin[] }))
const installVersionMock = vi.hoisted(() => vi.fn())
const installRuntimeMock = vi.hoisted(() => vi.fn())
const toastSpy = vi.hoisted(() => vi.fn())
// Mutable so individual tests can run actions against a running instance.
const instanceStatus = vi.hoisted(() => ({ current: 'stopped' as string }))

vi.mock('@/services', () => ({
  repository: {
    installPlugin: installPluginMock,
    latestPluginVersion: (...args: unknown[]) => latest(...args),
    setPluginEnabled: (...args: unknown[]) => toggled(...args),
    uninstallPlugin: (...args: unknown[]) => uninstalled(...args),
    installVersion: (...args: unknown[]) => installVersionMock(...args),
    installRuntime: (...args: unknown[]) => installRuntimeMock(...args),
  },
  Cancelled: class Cancelled extends Error {},
}))
vi.mock('./uiStore', () => ({
  useUIStore: { getState: () => ({ toast: toastSpy, push: vi.fn() }) },
}))
vi.mock('./settingsStore', () => ({
  useSettingsStore: { getState: () => ({ pendingReleaseAlerts: false, set: vi.fn() }) },
}))
// One instance `inst` with a single checkable plugin `p-a` (version 1.0.0).
// Plugin actions reach the instance store through the `storeRefs` seam (the
// module graph stays acyclic); mocking that seam is the stable boundary —
// the real instance store is never loaded here.
vi.mock('./storeRefs', () => ({
  registerCatalogStore: vi.fn(),
  registerInstanceStore: vi.fn(),
  catalogState: () => ({ pluginTransfers: {} }),
  instanceState: () => ({
    byId: (id: string) =>
      id === 'inst'
        ? { id: 'inst', name: 'Inst', plugins: installed.current }
        : undefined,
    updateInstance,
    stateOf: () => ({ status: instanceStatus.current }),
  }),
}))

import { useCatalogStore } from './catalogStore'

beforeEach(() => {
  installPluginMock.mockReset()
  latest.mockReset()
  toggled.mockReset()
  uninstalled.mockReset()
  updateInstance.mockReset()
  installed.current = [{ pluginId: 'p-a', version: '1.0.0', enabled: true }]
  installVersionMock.mockReset()
  installRuntimeMock.mockReset()
  toastSpy.mockReset()
  instanceStatus.current = 'stopped'
  useCatalogStore.setState({
    latestVersions: {},
    pluginTransfers: {},
    versionTransfers: {},
    runtimeTransfers: {},
    versions: [],
    runtimes: [],
    plugins: [{ ...pluginSeed[0], id: 'p-a', name: 'A', source: { kind: 'npm', pkg: 'p-a' } }],
  })
})

describe('update-check state machine (§R5)', () => {
  it('a successful probe records a resolved state', async () => {
    latest.mockResolvedValue('2.0.0')
    await useCatalogStore.getState().refreshLatestVersions('inst')
    expect(useCatalogStore.getState().latestVersions['p-a']).toEqual({
      status: 'resolved',
      latest: '2.0.0',
    })
  })

  it('a first failure is an error; a later success is recoverable', async () => {
    latest.mockRejectedValueOnce(new Error('network down'))
    await useCatalogStore.getState().refreshLatestVersions('inst')
    expect(useCatalogStore.getState().latestVersions['p-a']).toEqual({
      status: 'error',
      message: 'network down',
    })
    // Auto refresh retries only never-checked / errored plugins — the errored
    // one is re-queried and now succeeds.
    latest.mockResolvedValueOnce('2.1.0')
    await useCatalogStore.getState().refreshLatestVersions('inst')
    expect(useCatalogStore.getState().latestVersions['p-a']).toEqual({
      status: 'resolved',
      latest: '2.1.0',
    })
  })

  it('a null from the repository is `unresolvable`, never auto-retried', async () => {
    latest.mockResolvedValue(null)
    await useCatalogStore.getState().refreshLatestVersions('inst')
    expect(useCatalogStore.getState().latestVersions['p-a']).toEqual({ status: 'unresolvable' })
    latest.mockClear()
    await useCatalogStore.getState().refreshLatestVersions('inst') // auto
    expect(latest).not.toHaveBeenCalled() // non-npm source must not loop (§R5)
    // A manual re-check, however, will poll it once more on demand.
    await useCatalogStore.getState().recheckLatestVersions('inst')
    expect(latest).toHaveBeenCalledTimes(1)
  })

  it('a resolved plugin is not re-polled by auto refresh, but is by manual re-check', async () => {
    latest.mockResolvedValue('1.5.0')
    await useCatalogStore.getState().refreshLatestVersions('inst')
    expect(useCatalogStore.getState().latestVersions['p-a'].status).toBe('resolved')
    latest.mockClear()
    await useCatalogStore.getState().refreshLatestVersions('inst') // auto: settled, skip
    expect(latest).not.toHaveBeenCalled()
    await useCatalogStore.getState().recheckLatestVersions('inst') // manual: force
    expect(latest).toHaveBeenCalledTimes(1)
  })

  it('concurrent refreshes never double-query an in-flight plugin', async () => {
    let release: (v: string) => void = () => {}
    latest.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          release = resolve
        }),
    )
    const a = useCatalogStore.getState().refreshLatestVersions('inst')
    const b = useCatalogStore.getState().refreshLatestVersions('inst')
    // The second call sees `checking` and skips, so only one probe is issued.
    expect(latest).toHaveBeenCalledTimes(1)
    release('3.0.0')
    await Promise.all([a, b])
    expect(useCatalogStore.getState().latestVersions['p-a']).toEqual({
      status: 'resolved',
      latest: '3.0.0',
    })
  })

  it('a superseded (stale) response must not overwrite a newer check', async () => {
    // Deterministic generation guard (no timing race): the first probe is an
    // error that resolves late (generation 1), the second resolves '2.0.0'
    // immediately (generation 2, after an explicit re-check cleared the
    // in-flight gate). The late error must NOT clobber the fresh result —
    // exactly the "换源 / 强制刷新时旧响应覆盖新查询" case §R5 calls out.
    let rejectFirst: (e: Error) => void = () => {}
    const firstProbe = new Promise<string>((_, rej) => {
      rejectFirst = rej
    })
    latest
      .mockImplementationOnce(() => firstProbe)
      .mockResolvedValueOnce('2.0.0')

    // Start the first (slow) check; do not await it.
    void useCatalogStore.getState().refreshLatestVersions('inst')
    // Force a second check: clear the in-flight gate, then re-query.
    useCatalogStore.setState((s) => ({
      latestVersions: { ...s.latestVersions, 'p-a': undefined as never },
    }))
    await useCatalogStore.getState().recheckLatestVersions('inst')
    expect(useCatalogStore.getState().latestVersions['p-a']).toEqual({
      status: 'resolved',
      latest: '2.0.0',
    })
    // Now the stale first probe fails late; it must be discarded by the
    // generation guard, leaving '2.0.0' intact.
    rejectFirst(new Error('late network drop'))
    await new Promise((r) => setTimeout(r, 0))
    expect(useCatalogStore.getState().latestVersions['p-a']).toEqual({
      status: 'resolved',
      latest: '2.0.0',
    })
  })
})

describe('已装插件更新', () => {
  const row = { pluginId: 'team/repo', registryId: 'p-a', version: '1.0.0', enabled: false }

  it('按安装记录更新指定版本，保留原开关和同仓库其他包', async () => {
    const sibling = { ...row, registryId: 'p-b', enabled: true }
    installed.current = [sibling, row]
    installPluginMock.mockResolvedValue({ version: '2.0.0', registryId: 'p-a' })
    const result = await useCatalogStore.getState().installPlugin('inst', 'p-a', '2.0.0', row)
    expect(result).toBe('installed')
    expect(installPluginMock.mock.calls[0].slice(4)).toEqual(['2.0.0', '1.0.0'])
    expect(updateInstance).toHaveBeenCalledWith('inst', {
      plugins: [sibling, { ...row, pluginId: 'p-a', version: '2.0.0' }],
    })
  })

  it('拒绝已变更、有歧义或已改为链接的安装记录', async () => {
    const { installPlugin } = useCatalogStore.getState()
    for (const plugins of [
      [{ ...row, version: '1.1.0' }],
      [{ ...row, pluginId: 'another/repo' }],
      [row, { ...row, pluginId: 'another/repo' }],
      [{ ...row, linked: true }],
    ]) {
      installed.current = plugins
      expect(await installPlugin('inst', 'p-a', '2.0.0', row)).toBe('incomplete')
    }
    expect(installPluginMock).not.toHaveBeenCalled()
  })

  it('等待下载名额时安装记录发生变化，不能把更新当成新安装', async () => {
    installed.current = [row]
    const pending = useCatalogStore.getState().installPlugin('inst', 'p-a', '2.0.0', row)
    installed.current = []
    expect(await pending).toBe('incomplete')
    expect(installPluginMock).not.toHaveBeenCalled()
    expect(useCatalogStore.getState().pluginTransfers).toEqual({})
  })
})

describe('plugin toggle serialization', () => {
  it('a double-click does not race two writes to the same patch file', async () => {
    // Two clicks used to fire two `cordis.patch.yml` writes; whichever request
    // landed last decided the file while whichever response landed last
    // decided the switch, so the UI could show the opposite of what DSH loads.
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    toggled.mockImplementation(async () => {
      await gate
    })

    const first = useCatalogStore.getState().setPluginEnabled('inst', installed.current[0], true)
    const second = useCatalogStore.getState().setPluginEnabled('inst', installed.current[0], false)
    release()
    await Promise.all([first, second])

    expect(toggled).toHaveBeenCalledTimes(1)
  })
})

describe('plugin toggle runtime semantics', () => {
  it('a toggle while the instance runs promises the NEXT launch, not the live one', async () => {
    // `cordis.patch.yml` is read at launch only; the old silent success made
    // the switch moving look like the running process had re-read it.
    instanceStatus.current = 'running'
    toggled.mockResolvedValue(undefined)
    await useCatalogStore.getState().setPluginEnabled('inst', installed.current[0], false)
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'info',
        title: expect.stringContaining('重启实例后生效'),
      }),
    )
    expect(toastSpy).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'success' }))
  })

  it('a toggle while stopped reports plain success', async () => {
    toggled.mockResolvedValue(undefined)
    await useCatalogStore.getState().setPluginEnabled('inst', installed.current[0], true)
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'success', title: expect.stringContaining('已启用') }),
    )
  })
})

describe('transfer progress isolation', () => {
  it('installVersion updates versionTransfers on same-stage ticks without replacing versions array', async () => {
    useCatalogStore.setState({
      versions: [
        {
          id: 'dsh-1.0.0',
          name: '1.0.0',
          channel: 'stable',
          releasedAt: '2026-01-01T00:00:00Z',
          size: 1000,
          requiresNode: [22],
          notes: [],
          source: { tarball: 'https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-1.0.0.tgz' },
          state: { kind: 'available' },
        },
      ],
    })

    let versionsAtFirstDownload: unknown
    let versionsAtSecondDownload: unknown
    installVersionMock.mockImplementation(
      async (
        _version: unknown,
        onProgress: (p: {
          stage: string
          progress?: number
          bytesDone?: number
          bytesPerSec?: number
          detail?: string
        }) => void,
      ) => {
        onProgress({ stage: 'downloading', progress: 0.25, bytesDone: 250, bytesPerSec: 100 })
        versionsAtFirstDownload = useCatalogStore.getState().versions
        onProgress({ stage: 'downloading', progress: 0.75, bytesDone: 750, bytesPerSec: 200 })
        versionsAtSecondDownload = useCatalogStore.getState().versions
        expect(useCatalogStore.getState().versionTransfers['dsh-1.0.0']).toMatchObject({
          stage: 'downloading',
          progress: 0.75,
          bytesDone: 750,
          bytesPerSec: 200,
        })
        onProgress({
          stage: 'installingDeps',
          progress: 0.1,
          detail: '正在使用 pnpm 安装依赖（共享缓存）…',
        })
        expect(useCatalogStore.getState().versionTransfers['dsh-1.0.0']).toMatchObject({
          stage: 'installing-deps',
          detail: '正在使用 pnpm 安装依赖（共享缓存）…',
        })
      },
    )

    await useCatalogStore.getState().installVersion('dsh-1.0.0')
    expect(versionsAtSecondDownload).toBe(versionsAtFirstDownload)
    expect(useCatalogStore.getState().versionTransfers['dsh-1.0.0']).toBeUndefined()
    expect(useCatalogStore.getState().versions[0].state.kind).toBe('installed')
  })

  it('installRuntime updates runtimeTransfers on same-stage ticks and clears on finish', async () => {
    useCatalogStore.setState({
      runtimes: [
        {
          id: 'node-22.12.0',
          name: 'Node 22',
          major: 22,
          version: '22.12.0',
          size: 30_000_000,
          lts: true,
          state: { kind: 'available' },
        },
      ],
    })

    let runtimesAtFirstDownload: unknown
    let runtimesAtSecondDownload: unknown
    installRuntimeMock.mockImplementation(
      async (
        _runtime: unknown,
        onProgress: (p: {
          stage: string
          progress?: number
          bytesDone?: number
          bytesPerSec?: number
        }) => void,
      ) => {
        onProgress({ stage: 'downloading', progress: 0.3, bytesDone: 900, bytesPerSec: 300 })
        runtimesAtFirstDownload = useCatalogStore.getState().runtimes
        onProgress({ stage: 'downloading', progress: 0.6, bytesDone: 1800, bytesPerSec: 600 })
        runtimesAtSecondDownload = useCatalogStore.getState().runtimes
        expect(useCatalogStore.getState().runtimeTransfers['node-22.12.0']).toMatchObject({
          stage: 'downloading',
          progress: 0.6,
          bytesDone: 1800,
          bytesPerSec: 600,
        })
      },
    )

    await useCatalogStore.getState().installRuntime('node-22.12.0')
    expect(runtimesAtSecondDownload).toBe(runtimesAtFirstDownload)
    expect(useCatalogStore.getState().runtimeTransfers['node-22.12.0']).toBeUndefined()
    expect(useCatalogStore.getState().runtimes[0].state.kind).toBe('installed')
  })
})


describe('exact plugin uninstall', () => {
  const first: InstalledPlugin = { pluginId: 'team/repo', registryId: 'first-pkg', version: '1.0.0', enabled: true }
  const second: InstalledPlugin = { ...first, registryId: '@scope/second-pkg', version: '2.0.0' }
  it('selects the second legacy row and patches only that installation on success', async () => {
    installed.current = [first, second]
    let release: () => void = () => {}
    uninstalled.mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve }))
    const running = useCatalogStore.getState().uninstallPlugin('inst', second)
    expect(uninstalled).toHaveBeenCalledWith(expect.objectContaining({ id: 'inst' }), second)
    expect(useCatalogStore.getState().pluginTransfers).toMatchObject({
      [`p:inst:${uninstallPluginTransferId(second)}`]: { stage: 'removing' },
    })
    expect(useCatalogStore.getState().pluginTransfers).not.toHaveProperty(`p:inst:${uninstallPluginTransferId(first)}`)
    release()
    await running
    expect(updateInstance).toHaveBeenCalledWith('inst', { plugins: [first] })
    expect(useCatalogStore.getState().pluginTransfers).toEqual({})
  })

  it('rejects ambiguous and changed selections; backend failure retains all rows', async () => {
    installed.current = [first, second, { ...second, pluginId: 'other/alias' }]
    await useCatalogStore.getState().uninstallPlugin('inst', second)
    installed.current = [first, { ...second, version: '3.0.0' }]
    await useCatalogStore.getState().uninstallPlugin('inst', second)
    expect(uninstalled).not.toHaveBeenCalled()
    installed.current = [first, second]
    uninstalled.mockRejectedValueOnce(new Error('disk identity changed'))
    await useCatalogStore.getState().uninstallPlugin('inst', second)
    expect(uninstalled).toHaveBeenCalledTimes(1)
    expect(updateInstance).not.toHaveBeenCalled()
    expect(useCatalogStore.getState().pluginTransfers).toEqual({})
  })
})

describe('PHL 复核 · 插件开关', () => {
  it('点击第二个同名项时，只向仓库提交第二项，只更新对应行', async () => {
    const first = { pluginId: 'team/repo', registryId: 'first-pkg', version: '1.0.0', enabled: true }
    const second = { ...first, registryId: '@scope/second-pkg', version: '2.0.0' }
    installed.current = [first, second]
    await useCatalogStore.getState().setPluginEnabled('inst', second, false)
    expect.soft(toggled.mock.calls[0]?.[1]?.registryId).toBe(second.registryId)
    expect(updateInstance).toHaveBeenCalledWith('inst', { plugins: [first, { ...second, enabled: false }] })
  })

  it('提交本地链接的启停配置，失败时保留原状态并提示错误', async () => {
    const row = { pluginId: 'dev', registryId: 'dev', version: '1.0.0', enabled: true, linked: true, manageable: true }
    installed.current = [row]
    toggled.mockRejectedValueOnce(new Error('写入失败'))
    const { setPluginEnabled } = useCatalogStore.getState()
    await setPluginEnabled('inst', row, false)
    expect(toggled).toHaveBeenCalledOnce()
    expect(updateInstance).not.toHaveBeenCalled()
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }))
    await setPluginEnabled('inst', row, false)
    expect(updateInstance).toHaveBeenCalledWith('inst', { plugins: [{ ...row, enabled: false }] })
  })

  it('不写入重复或版本已变的安装记录', async () => {
    const row = { ...installed.current[0], registryId: 'pkg' }
    const newer = { ...row, version: '2.0.0' }
    const { setPluginEnabled } = useCatalogStore.getState()
    installed.current = [row, newer]
    await setPluginEnabled('inst', row, false)
    installed.current = [newer]
    await setPluginEnabled('inst', row, false)
    expect(toggled).not.toHaveBeenCalled()
    expect(updateInstance).not.toHaveBeenCalled()
  })

  it('旧开关请求返回时不改写已换版的插件', async () => {
    const row = installed.current[0]
    toggled.mockImplementationOnce(async () => { installed.current = [{ ...row, version: '2.0.0' }] })
    await useCatalogStore.getState().setPluginEnabled('inst', row, false)
    expect(toggled).toHaveBeenCalledOnce()
    expect(updateInstance).not.toHaveBeenCalled()
    expect(toastSpy).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'success' }))
  })
})
