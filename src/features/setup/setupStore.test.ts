import { setLanguage } from '@/i18n'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DshVersion, Instance, InstanceDraft, Runtime } from '@/types'

// Node 26 can share a single localStorage file across Vitest workers. Keep
// wizard preferences (especially autoOpenWebUi) local to this suite.
vi.hoisted(() => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
})

const mocks = vi.hoisted(() => ({
  installVersion: vi.fn(), installRuntime: vi.fn(), createInstance: vi.fn(),
  launch: vi.fn(), stop: vi.fn(), saveInstance: vi.fn(), openDshWebUi: vi.fn(),
  createInstanceDir: vi.fn(), deleteInstanceDir: vi.fn(), launchInstance: vi.fn(), cancelLaunch: vi.fn(),
}))
vi.mock('@/services', async () => ({ ...await import('@/services/repository'), repository: mocks }))
vi.mock('@/lib/desktop', () => ({
  isDesktop: true, openDshWebUi: mocks.openDshWebUi, enrichModelMetadata: vi.fn(),
  createInstanceDir: mocks.createInstanceDir, deleteInstanceDir: mocks.deleteInstanceDir,
  launchInstance: mocks.launchInstance, cancelLaunch: mocks.cancelLaunch,
  onInstanceExited: async () => () => {}, onWebuiPageError: async () => () => {},
}))

import { Cancelled, LaunchError } from '@/services'
import { tauriInstanceOverrides } from '@/services/tauriInstances'
import { tauriLaunchOverrides } from '@/services/tauriLaunches'
import { useCatalogStore } from '@/stores/catalogStore'
import { useInstanceStore } from '@/stores/instanceStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSetupStore } from './setupStore'

const version: DshVersion = {
  id: 'dsh-1.0.0', name: '1.0.0', channel: 'stable', releasedAt: '2026-11-01',
  requiresNode: [24], size: 1, notes: [], state: { kind: 'available' },
}
const runtime: Runtime = {
  id: 'node-24.1.0', name: 'Node 24', version: '24.1.0', major: 24, lts: true,
  size: 1, state: { kind: 'available' },
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

beforeEach(async () => {
  await useInstanceStore.getState().flushWrites()
  vi.resetAllMocks()
  useSettingsStore.setState({ root: 'D:/phl-setup-test', guideSeen: false, autoOpenWebUi: true, portStart: 3080 })
  useCatalogStore.setState({ versions: [{ ...version }], runtimes: [{ ...runtime }], loaded: true })
  useInstanceStore.setState({ instances: [], states: {}, createProgress: null })
  useSetupStore.setState({ instanceId: null, status: 'idle', open: false })
  mocks.installRuntime.mockResolvedValue(undefined)
  mocks.installVersion.mockResolvedValue(undefined)
  mocks.saveInstance.mockResolvedValue(undefined)
  mocks.stop.mockResolvedValue(undefined)
  mocks.openDshWebUi.mockResolvedValue({ ok: true, how: 'window' })
  mocks.createInstance.mockImplementation(async (draft: InstanceDraft) => ({
    ...draft, id: 'first-instance', profile: 'web', dshHome: '', workspace: '',
    plugins: [], snapshots: [], createdAt: '', totalRuntime: 0, diskUsage: 0, env: {}, args: [],
  } as Instance))
  mocks.launch.mockResolvedValue({ pid: 100, port: 3080, webUrl: 'http://localhost:3080/?token=test' })
  useSetupStore.getState().show()
})

describe('instance setup', () => {
  it('updates only the suggested name when switching language', () => {
    const setup = useSetupStore.getState()
    try {
      setup.configure({ note: '项目', autoPort: false, port: 5200 })
      setLanguage('en')
      setup.refreshSuggestedName()
      expect(useSetupStore.getState()).toMatchObject({ name: 'My DSH', note: '项目', port: 5200 })
      setup.configure({ name: 'My DSH' })
      setLanguage('zh-CN')
      setup.refreshSuggestedName()
      expect(useSetupStore.getState().name).toBe('My DSH')
    } finally {
      setLanguage('zh-CN')
    }
  })

  it('creates without launching, then offers a new draft with safe defaults', async () => {
    const options = { autoPort: false, port: 4111, note: 'test', hue: 4, apiInheritance: 'none' } as const
    useSetupStore.getState().configure(options)
    await useSetupStore.getState().run(false)
    expect(mocks.createInstance.mock.calls[0][0]).toMatchObject(options)
    expect(useSetupStore.getState().status).toBe('complete')
    expect(mocks.launch).not.toHaveBeenCalled()
    expect(mocks.openDshWebUi).not.toHaveBeenCalled()
    useSetupStore.getState().close()
    useSetupStore.getState().show()
    expect(useSetupStore.getState()).toMatchObject({
      status: 'idle', name: '我的 DSH 2', instanceId: null, note: '', autoPort: true, apiInheritance: 'default',
    })
  })

  it.each([80, 65536, 3090.5, NaN])('rejects invalid fixed port %s before downloading', async (port) => {
    useSetupStore.getState().configure({ autoPort: false, port })
    await useSetupStore.getState().run(false)
    expect(useSetupStore.getState().error).toContain('端口')
    expect(mocks.installRuntime).not.toHaveBeenCalled()
    expect(mocks.createInstance).not.toHaveBeenCalled()
  })

  it('installs Node before DSH, then creates, launches and opens exactly once', async () => {
    const order: string[] = []
    mocks.installRuntime.mockImplementation(async () => { order.push('runtime') })
    mocks.installVersion.mockImplementation(async () => { order.push('version') })
    mocks.createInstance.mockImplementationOnce(async (draft: InstanceDraft) => {
      order.push('create')
      return { ...draft, id: 'first-instance', plugins: [], totalRuntime: 0 } as unknown as Instance
    })
    mocks.launch.mockImplementation(async () => {
      order.push('launch')
      return { pid: 100, port: 3080, webUrl: 'http://localhost:3080/?token=test' }
    })
    mocks.openDshWebUi.mockImplementation(async () => { order.push('open'); return { ok: true } })
    await useSetupStore.getState().run()
    expect(order).toEqual(['runtime', 'version', 'create', 'launch', 'open'])
    expect(useSetupStore.getState().status).toBe('complete')
    expect(useSettingsStore.getState().guideSeen).toBe(true)
    expect(mocks.openDshWebUi).toHaveBeenCalledTimes(1)
  })

  it('does not let a template import race a pending creation or clear its progress', async () => {
    const started = deferred()
    const finish = deferred()
    mocks.createInstance.mockImplementationOnce(async (draft: InstanceDraft) => {
      started.resolve()
      await finish.promise
      return { ...draft, id: 'created' }
    })
    const pending = useSetupStore.getState().run(false)
    await started.promise
    const draft = mocks.createInstance.mock.calls[0][0]
    await expect(useInstanceStore.getState().createInstance(draft)).rejects.toThrow('已有实例创建任务')
    expect(useInstanceStore.getState().createProgress).not.toBeNull()
    finish.resolve()
    await pending
    expect(useInstanceStore.getState().createProgress).toBeNull()
    expect(useInstanceStore.getState().instances.map((row) => row.id)).toEqual(['created'])
    expect(mocks.createInstance).toHaveBeenCalledTimes(1)
  })

  it('stops after a download failure and retries without duplicating completed components', async () => {
    mocks.installVersion.mockRejectedValueOnce(new Error('registry timed out'))
    await useSetupStore.getState().run()
    expect(useSetupStore.getState()).toMatchObject({ status: 'failed', instanceId: null })
    expect(useSetupStore.getState().error).toContain('registry timed out')
    expect(mocks.createInstance).not.toHaveBeenCalled()
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().status).toBe('complete')
    expect(mocks.installRuntime).toHaveBeenCalledTimes(1)
    expect(mocks.createInstance).toHaveBeenCalledTimes(1)
  })

  it('preserves a runtime failure reason and creates no instance', async () => {
    mocks.installRuntime.mockRejectedValueOnce(new Error('checksum mismatch'))
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().error).toContain('checksum mismatch')
    expect(mocks.installVersion).not.toHaveBeenCalled()
    expect(mocks.createInstance).not.toHaveBeenCalled()
  })

  it('reuses the same instance after launch failure', async () => {
    mocks.launch.mockRejectedValueOnce(new LaunchError('启动失败', '端口被占用'))
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().status).toBe('failed')
    expect(useSetupStore.getState().error).toContain('端口被占用')
    expect(useSettingsStore.getState().guideSeen).toBe(false)
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().status).toBe('complete')
    expect(mocks.createInstance).toHaveBeenCalledTimes(1)
  })

  it('retries only opening WebUI when the window fails', async () => {
    mocks.openDshWebUi.mockResolvedValueOnce({ ok: false, reason: 'window failed' })
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().status).toBe('failed')
    expect(useSetupStore.getState().error).toContain('window failed')
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().status).toBe('complete')
    expect(mocks.launch).toHaveBeenCalledTimes(1)
    expect(mocks.createInstance).toHaveBeenCalledTimes(1)
    expect(mocks.openDshWebUi).toHaveBeenCalledTimes(2)
  })

  it('rejects incompatible selections before any download or creation', async () => {
    useCatalogStore.setState({ runtimes: [{ ...runtime, major: 20 }] })
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().error).toContain('不匹配')
    expect(mocks.installRuntime).not.toHaveBeenCalled()
  })

  it('ignores repeated start clicks and cancels a download before creating', async () => {
    const started = deferred()
    mocks.installRuntime.mockImplementation(async (_runtime, _progress, signal: AbortSignal) => {
      started.resolve()
      await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Cancelled())))
    })
    const run = useSetupStore.getState().run()
    await started.promise
    await useSetupStore.getState().run()
    useSetupStore.getState().cancel()
    expect(useSetupStore.getState().status).toBe('cancelling')
    await run
    expect(useSetupStore.getState().status).toBe('cancelled')
    expect(mocks.installRuntime).toHaveBeenCalledTimes(1)
    expect(mocks.createInstance).not.toHaveBeenCalled()
  })

  it('stops a launch that finishes while cancellation is arriving and can resume it', async () => {
    const started = deferred()
    const finish = deferred()
    mocks.launch.mockImplementationOnce(async () => {
      started.resolve()
      await finish.promise
      return { pid: 100, port: 3080, webUrl: 'http://localhost:3080/?token=test' }
    })
    const run = useSetupStore.getState().run()
    await started.promise
    useSetupStore.getState().cancel()
    finish.resolve()
    await run
    expect(useSetupStore.getState().status).toBe('cancelled')
    expect(mocks.stop).toHaveBeenCalledTimes(1)
    expect(mocks.openDshWebUi).not.toHaveBeenCalled()
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().status).toBe('complete')
    expect(mocks.createInstance).toHaveBeenCalledTimes(1)
  })

  it('refuses to borrow or cancel another workflow transfer', async () => {
    useCatalogStore.setState({ versions: [{ ...version, state: { kind: 'queued' } }] })
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().error).toContain('其他任务')
    expect(mocks.installRuntime).not.toHaveBeenCalled()
  })

  it('桌面创建已提交时取消，保留目录并继续使用同一个实例', async () => {
    const started = deferred()
    const finish = deferred()
    mocks.createInstance.mockImplementationOnce(tauriInstanceOverrides.createInstance)
    mocks.createInstanceDir.mockImplementationOnce(async (manifest) => {
      started.resolve()
      await finish.promise
      return { ...manifest, plugins: [], snapshots: [], dshHome: '', workspace: '' }
    })
    mocks.deleteInstanceDir.mockResolvedValue(undefined)
    const run = useSetupStore.getState().run()
    await started.promise
    useSetupStore.getState().cancel()
    finish.resolve()
    await run
    const id = mocks.createInstanceDir.mock.calls[0][0].id
    expect(mocks.deleteInstanceDir).not.toHaveBeenCalled()
    expect(useSetupStore.getState()).toMatchObject({ status: 'cancelled', instanceId: id })
    expect(useInstanceStore.getState().byId(id)?.name).toBe('我的 DSH')
    expect(useInstanceStore.getState().createProgress).toBeNull()
    expect(mocks.launch).not.toHaveBeenCalled()
    useSetupStore.getState().configure({ name: 'another name' })
    expect(useSetupStore.getState().name).toBe('我的 DSH')
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().status).toBe('complete')
    expect(mocks.createInstance).toHaveBeenCalledTimes(1)
    expect(mocks.launch.mock.calls[0][0].id).toBe(id)
  })

  it.each([
    ['cancelled', 'cancelled', null],
    ['[permission] 无法读取实例目录', 'failed', '无法读取实例目录'],
  ])('桌面启动时取消，保留后端返回的结果 %s', async (message, status, detail) => {
    mocks.launch.mockImplementationOnce(tauriLaunchOverrides.launch)
    mocks.launchInstance.mockImplementationOnce(async () => {
      useSetupStore.getState().cancel()
      throw message
    })
    await useSetupStore.getState().run()
    expect(mocks.cancelLaunch).toHaveBeenCalledOnce()
    expect(useSetupStore.getState().status).toBe(status)
    if (detail) expect(useSetupStore.getState().error).toContain(detail)
    expect(mocks.openDshWebUi).not.toHaveBeenCalled()
  })

  it('下载期间其他流程创建了同名实例时，保留草稿供改名后重试', async () => {
    mocks.installVersion.mockImplementationOnce(async () => {
      useInstanceStore.getState().admitInstance({ id: 'other', name: '我的 DSH', port: 3080 } as Instance)
    })
    await useSetupStore.getState().run(false)
    expect(useSetupStore.getState().error).toContain('同名')
    expect(mocks.createInstance).not.toHaveBeenCalled()
    useSetupStore.getState().configure({ name: '另一个实例' })
    await useSetupStore.getState().run(false)
    expect(mocks.createInstance.mock.calls[0][0]).toMatchObject({ name: '另一个实例', port: 3081 })
    expect(mocks.installVersion).toHaveBeenCalledOnce()
  })

  it('下载期间最后一个端口已被其他实例选用，自动分配仍给出有效端口', async () => {
    useSettingsStore.setState({ portStart: 65535 })
    mocks.installVersion.mockImplementationOnce(async () => {
      useInstanceStore.getState().admitInstance({ id: 'other', name: '其他', port: 65535 } as Instance)
    })
    await useSetupStore.getState().run(false)
    expect(mocks.createInstance.mock.calls[0][0].port).toBe(1024)
  })

  it('桌面刚完成创建时目录已改变，不能把旧目录实例登记或启动到新目录', async () => {
    mocks.createInstance.mockImplementationOnce(async (draft) => {
      useSettingsStore.setState({ root: 'D:/another-root' })
      return { ...draft, id: 'old-root' }
    })
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().error).toContain('原目录')
    expect(useInstanceStore.getState().instances).toEqual([])
    expect(mocks.launch).not.toHaveBeenCalled()
  })

  it('does not report cancellation as successful while a surviving process cannot be stopped', async () => {
    const started = deferred()
    const finish = deferred()
    mocks.launch.mockImplementationOnce(async () => {
      started.resolve()
      await finish.promise
      return { pid: 100, port: 3080, webUrl: 'http://localhost:3080/?token=test' }
    })
    mocks.stop.mockRejectedValueOnce(new Error('access denied'))
    const run = useSetupStore.getState().run()
    await started.promise
    useSetupStore.getState().cancel()
    finish.resolve()
    await run
    expect(useSetupStore.getState().status).toBe('failed')
    expect(useSetupStore.getState().error).toContain('未能确认')
    expect(useInstanceStore.getState().stateOf('first-instance').status).toBe('running')
    expect(mocks.openDshWebUi).not.toHaveBeenCalled()
  })

  it('does not continue creation after a root switch', async () => {
    mocks.installVersion.mockImplementationOnce(async () => {
      useSettingsStore.setState({ root: 'D:/another-root' })
    })
    await useSetupStore.getState().run()
    expect(useSetupStore.getState().error).toContain('数据目录已变更')
    expect(mocks.createInstance).not.toHaveBeenCalled()
  })
})

describe('PHL 复核 · 统一创建入口', () => {
  it('取消和安装失败同时发生时，保留后端的错误', async () => {
    mocks.installVersion.mockImplementationOnce(async () => {
      useSetupStore.getState().cancel()
      throw new Error('目录不可写')
    })
    await useSetupStore.getState().run()
    expect(useSetupStore.getState()).toMatchObject({ status: 'failed', error: '目录不可写' })
    expect(mocks.createInstance).not.toHaveBeenCalled()
  })

  it('关闭自动打开后，创建并启动应保持进程运行，但不打开 WebUI', async () => {
    useSettingsStore.setState({ autoOpenWebUi: false })
    await useSetupStore.getState().run()
    expect(mocks.launch).toHaveBeenCalledOnce()
    expect(useInstanceStore.getState().stateOf('first-instance').status).toBe('running')
    expect(mocks.openDshWebUi).not.toHaveBeenCalled()
    expect(useSetupStore.getState().status).toBe('complete')
  })

  it('关闭自动打开时，已启动但没有 WebUI 地址也算启动成功', async () => {
    useSettingsStore.setState({ autoOpenWebUi: false })
    mocks.launch.mockResolvedValueOnce({ pid: 100, port: 3080 })
    await useSetupStore.getState().run()
    expect(useInstanceStore.getState().stateOf('first-instance').status).toBe('running')
    expect(useSetupStore.getState().status).toBe('complete')
  })
})
