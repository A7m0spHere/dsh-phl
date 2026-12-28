import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Instance, InstanceRuntimeState } from '@/types'

const mocks = vi.hoisted(() => ({
  stop: vi.fn(), launch: vi.fn(), saveInstance: vi.fn(), toast: vi.fn(), listInstances: vi.fn(),
  openDshWebUi: vi.fn(), recoverInstanceTransactions: vi.fn(),
  cloneInstance: vi.fn(), deleteInstance: vi.fn(), measureDiskUsage: vi.fn(),
  createSnapshot: vi.fn(), restoreSnapshot: vi.fn(), deleteSnapshot: vi.fn(),
  onExit: null as null | ((event: { instanceId: string; pid: number; code: number | null }) => void),
  onPageError: null as null | ((event: { instanceId: string; logPath: string; detail: string }) => void),
  push: vi.fn(),
}))
vi.mock('@/services', async () => ({
  ...await import('@/services/repository'),
  repository: mocks,
}))
vi.mock('@/lib/desktop', () => ({
  isDesktop: true,
  openDshWebUi: mocks.openDshWebUi,
  onInstanceExited: async (handler: typeof mocks.onExit) => { mocks.onExit = handler; return () => {} },
  onWebuiPageError: async (handler: typeof mocks.onPageError) => { mocks.onPageError = handler; return () => {} },
}))
// The lifecycle/snapshot actions read catalog state through the storeRefs
// seam (acyclic module graph); mocking that seam replaces the old
// './catalogStore' module mock.
vi.mock('./storeRefs', () => ({ registerInstanceStore: vi.fn(), registerCatalogStore: vi.fn(), catalogState: () => ({
  pluginTransfers: {}, versionById: vi.fn(), runtimeById: vi.fn(),
}) }))
vi.mock('./uiStore', () => ({ useUIStore: { getState: () => ({ toast: mocks.toast, push: mocks.push }) } }))

import { useSettingsStore } from './settingsStore'
import { useInstanceStore } from './instanceStore'
import { refreshInstanceRecoveries, retryInstanceRecovery } from './instanceRecovery'

const instance: Instance = {
  id: 'test', name: 'Test', kind: 'sandbox', hue: 0, versionId: 'dsh-1', runtimeId: 'node-22',
  port: 3080, autoPort: true, dshHome: '', workspace: '', profile: 'web', plugins: [],
  createdAt: '', totalRuntime: 100, diskUsage: 0, env: {}, args: [], snapshots: [],
}
const running: InstanceRuntimeState = {
  status: 'running', pid: 123, startedAt: Date.now() - 10_000, webUrl: 'http://localhost:3080/?token=test',
}

beforeEach(async () => {
  await useInstanceStore.getState().flushWrites()
  vi.clearAllMocks()
  mocks.saveInstance.mockResolvedValue(undefined)
  mocks.listInstances.mockResolvedValue([instance])
  mocks.openDshWebUi.mockResolvedValue({ ok: true, how: 'window' })
  await useInstanceStore.getState().reload()
  useInstanceStore.setState({ instances: [{ ...instance }], states: { test: { ...running } }, restarting: {}, stoppingAll: false })
})

describe('explicit recovery and passive refresh', () => {
  it('adopts verified bindings if a passive read clears the notice before the explicit reply', async () => {
    const restored = { ...instance, versionId: 'dsh-2', runtimeId: 'node-24' }
    useInstanceStore.setState({ instances: [{ ...instance, snapshotRecovery: 'pending' }] })
    let finish!: (records: Instance[]) => void
    mocks.recoverInstanceTransactions.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const recovery = retryInstanceRecovery(instance.id)
    await vi.waitFor(() => expect(mocks.recoverInstanceTransactions).toHaveBeenCalledOnce())
    mocks.listInstances.mockResolvedValueOnce([restored])
    await refreshInstanceRecoveries()
    expect(useInstanceStore.getState().byId(instance.id)).toMatchObject({
      versionId: instance.versionId, snapshotRecovery: undefined,
    })
    expect(mocks.recoverInstanceTransactions).toHaveBeenCalledOnce()

    finish([restored])
    expect(await recovery).toBe('recovered')
    expect(useInstanceStore.getState().byId(instance.id)).toMatchObject({
      versionId: restored.versionId, runtimeId: restored.runtimeId, snapshotRecovery: undefined,
    })
    expect(useInstanceStore.getState().stateOf(instance.id)).toEqual(running)
  })

  it('does not replace a newer independent binding while recovery is returning', async () => {
    useInstanceStore.setState({ instances: [{ ...instance, snapshotRecovery: 'pending' }] })
    let finish!: (records: Instance[]) => void
    mocks.recoverInstanceTransactions.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const recovery = retryInstanceRecovery(instance.id)
    await vi.waitFor(() => expect(mocks.recoverInstanceTransactions).toHaveBeenCalledOnce())
    const newer = { ...instance, versionId: 'dsh-3', runtimeId: 'node-26' }
    useInstanceStore.setState({ instances: [newer] })

    finish([{ ...instance, versionId: 'dsh-2', runtimeId: 'node-24' }])
    expect(await recovery).toBe('recovered')
    expect(useInstanceStore.getState().byId(instance.id)).toEqual(newer)
  })
})

describe('process panel controls', () => {
  it('keeps safe mode and its temporary port out of the saved instance', async () => {
    useInstanceStore.setState({ states: {} })
    mocks.launch.mockResolvedValue({ pid: 200, port: 3085 })
    mocks.stop.mockResolvedValue(undefined)
    const store = useInstanceStore.getState()
    await store.launch('test', { safeMode: true, autoOpenWebUi: false })
    expect(mocks.launch.mock.calls[0][1]).toMatchObject({ safeMode: true })
    expect(store.stateOf('test')).toMatchObject({ status: 'running', safeMode: true, activePort: 3085 })
    expect(store.portsInUse().get(3085)).toBe(instance.name)
    expect(await store.stop('test')).toBe(true)
    await store.flushWrites()
    expect(store.byId('test')).toEqual(instance)
    expect(mocks.saveInstance).not.toHaveBeenCalled()
  })

  it('restarts only after confirmed stop and deduplicates repeated restart clicks', async () => {
    let finishStop!: () => void
    mocks.stop.mockImplementation(() => new Promise<void>((resolve) => { finishStop = resolve }))
    mocks.launch.mockResolvedValue({ pid: 200, port: 3080, webUrl: 'http://localhost:3080/?token=new' })
    const first = useInstanceStore.getState().restart('test')
    const second = useInstanceStore.getState().restart('test')
    expect(useInstanceStore.getState().restarting.test).toBe(true)
    expect(mocks.launch).not.toHaveBeenCalled()
    finishStop()
    expect(await first).toBe(true)
    expect(await second).toBe(true)
    expect(mocks.stop).toHaveBeenCalledTimes(1)
    expect(mocks.launch).toHaveBeenCalledTimes(1)
    expect(useInstanceStore.getState().stateOf('test').pid).toBe(200)
    expect(useInstanceStore.getState().restarting).toEqual({})
  })

  it('waits for the stopped instance history to be saved before relaunching', async () => {
    let finishSave!: () => void
    mocks.stop.mockResolvedValue(undefined)
    mocks.saveInstance.mockImplementationOnce(() => new Promise<void>((resolve) => { finishSave = resolve }))
    mocks.launch.mockResolvedValue({ pid: 200, port: 3080, webUrl: 'http://localhost:3080/?token=new' })
    const restarted = useInstanceStore.getState().restart('test')
    await vi.waitFor(() => expect(mocks.saveInstance).toHaveBeenCalledTimes(1))
    expect(mocks.launch).not.toHaveBeenCalled()
    finishSave()
    expect(await restarted).toBe(true)
  })

  it('keeps a failed stop tracked and refuses to spawn a second process on restart', async () => {
    mocks.stop.mockRejectedValue(new Error('access denied'))
    mocks.launch.mockClear()
    expect(await useInstanceStore.getState().restart('test')).toBe(false)
    expect(mocks.launch).not.toHaveBeenCalled()
    expect(useInstanceStore.getState().stateOf('test')).toMatchObject({ ...running, error: { title: '停止失败' } })
  })

  it('cancels an in-flight launch before stopping all remaining running instances', async () => {
    const { Cancelled } = await import('@/services/repository')
    useInstanceStore.setState({
      instances: [instance, { ...instance, id: 'mate' }],
      states: { mate: { ...running, pid: 222 } },
    })
    mocks.stop.mockResolvedValue(undefined)
    mocks.launch.mockImplementation((_instance, _ctx, _progress, signal: AbortSignal) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Cancelled()))),
    )
    const launch = useInstanceStore.getState().launch('test')
    expect(await useInstanceStore.getState().stopAll()).toEqual([])
    await launch
    expect(useInstanceStore.getState().stateOf('test').status).toBe('stopped')
    expect(useInstanceStore.getState().stateOf('mate').status).toBe('stopped')
    expect(mocks.stop).toHaveBeenCalledTimes(1)
  })

  it('prevents a queued restart from relaunching after stop-all begins', async () => {
    let finishStop!: () => void
    mocks.stop.mockImplementation(() => new Promise<void>((resolve) => { finishStop = resolve }))
    mocks.launch.mockClear()
    const restart = useInstanceStore.getState().restart('test')
    const stopping = useInstanceStore.getState().stopAll()
    await useInstanceStore.getState().launch('test')
    finishStop()
    expect(await restart).toBe(false)
    expect(await stopping).toEqual([])
    expect(mocks.launch).not.toHaveBeenCalled()
    expect(useInstanceStore.getState().stoppingAll).toBe(false)
  })

  it('shares one stop-all operation and final result across callers', async () => {
    let finishStop!: () => void
    mocks.stop.mockImplementation(() => new Promise<void>((resolve) => { finishStop = resolve }))
    const store = useInstanceStore.getState()
    const first = store.stopAll()
    const second = store.stopAll()
    await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledTimes(1))
    finishStop()

    expect(await Promise.all([first, second])).toEqual([[], []])
    expect(second).toBe(first)
    expect(mocks.stop).toHaveBeenCalledTimes(1)
    expect(useInstanceStore.getState().stoppingAll).toBe(false)
  })

  it('reports partial stop-all failure without clearing the surviving process', async () => {
    useInstanceStore.setState({ instances: [instance, { ...instance, id: 'mate' }], states: { test: running, mate: { ...running, pid: 222 } } })
    mocks.stop.mockImplementation(async (target: Instance) => {
      if (target.id === 'test') throw new Error('access denied')
    })
    expect(await useInstanceStore.getState().stopAll()).toEqual(['test'])
    expect(useInstanceStore.getState().stateOf('test')).toMatchObject({ status: 'running', pid: 123 })
    expect(useInstanceStore.getState().stateOf('mate').status).toBe('stopped')
  })
})

describe('instance lifecycle', () => {
  it('keeps process exits received while reloading instances', async () => {
    const mate = { ...instance, id: 'mate', port: 3081 }
    useInstanceStore.setState({
      instances: [instance, mate],
      states: { test: { ...running, startedAt: undefined }, mate: { ...running, pid: 222 } },
    })
    let finishList!: (rows: Instance[]) => void
    mocks.listInstances.mockImplementationOnce(() => new Promise<Instance[]>((resolve) => { finishList = resolve }))
    const store = useInstanceStore.getState()
    const reloading = store.reload()
    mocks.onExit!({ instanceId: 'test', pid: 123, code: 7 })
    finishList([instance, mate])
    await reloading

    expect(store.stateOf('test')).toMatchObject({ status: 'stopped', lastExit: { code: 7 } })
    expect(store.portsInUse().has(instance.port)).toBe(false)
    expect(store.stateOf('mate')).toMatchObject({ status: 'running', pid: 222 })
  })

  it('keeps a failed stop tracked with its URL, port and original start time', async () => {
    mocks.stop.mockRejectedValue(new Error('access denied'))
    expect(await useInstanceStore.getState().stop('test')).toBe(false)
    expect(useInstanceStore.getState().stateOf('test')).toMatchObject({
      ...running, error: { title: '停止失败', detail: 'access denied' },
    })
    expect(useInstanceStore.getState().portsInUse().has(3080)).toBe(true)
    expect(mocks.saveInstance).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }))
  })

  it('banks runtime once when the exit event races a successful stop', async () => {
    mocks.stop.mockImplementation(async () => {
      mocks.onExit!({ instanceId: 'test', pid: 123, code: 0 })
      expect(useInstanceStore.getState().stateOf('test').status).toBe('stopping')
    })
    expect(await useInstanceStore.getState().stop('test')).toBe(true)
    await useInstanceStore.getState().flushWrites()
    expect(useInstanceStore.getState().stateOf('test').status).toBe('stopped')
    expect(useInstanceStore.getState().byId('test')!.totalRuntime).toBeGreaterThanOrEqual(110)
    expect(mocks.saveInstance).toHaveBeenCalledTimes(1)
  })

  it('accepts confirmed process exit even if taskkill then reports failure', async () => {
    mocks.stop.mockImplementation(async () => {
      mocks.onExit!({ instanceId: 'test', pid: 123, code: 0 })
      throw new Error('already exited')
    })
    expect(await useInstanceStore.getState().stop('test')).toBe(true)
    expect(useInstanceStore.getState().stateOf('test').status).toBe('stopped')
  })

  it('does not write the manifest for derived state updates', () => {
    useInstanceStore.getState().updateInstance('test', { diskUsage: 42, plugins: [], snapshots: [] })
    expect(useInstanceStore.getState().byId('test')!.diskUsage).toBe(42)
    expect(mocks.saveInstance).not.toHaveBeenCalled()
  })

  it('ignores a delayed exit event from an earlier process', () => {
    mocks.onExit!({ instanceId: 'test', pid: 122, code: 1 })
    expect(useInstanceStore.getState().stateOf('test')).toEqual(running)
  })

  it('surfaces a WebUI page boot failure while the process keeps running', () => {
    const detail =
      'HARNESS\nFailed to load plugins\nweb boot: 1 entry did not activate\n' +
      'dsh-bonk-pet: pending (waiting for service: settingsScope)'
    mocks.onPageError!({ instanceId: 'test', logPath: 'E:/x/logs/webui-errors.log', detail })
    const state = useInstanceStore.getState().stateOf('test')
    // The process is alive: the status must stay running — the failure rides along.
    expect(state.status).toBe('running')
    expect(state.lastWebuiError).toMatchObject({
      headline: 'WebUI 启动失败：1 个插件未能加载',
      logPath: 'E:/x/logs/webui-errors.log',
      detail,
    })
    expect(state.lastWebuiError!.causes[0]).toContain('dsh-bonk-pet')
    expect(state.lastWebuiError!.causes[0]).toContain('settingsScope')
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'error', action: expect.objectContaining({ label: '故障排查' }) }),
    )
    // The action opens the affected instance with recovery options.
    state.lastWebuiError && mocks.toast.mock.calls.at(-1)![0].action.run()
    expect(mocks.push).toHaveBeenCalledWith({ name: 'instance', id: 'test' })
  })

  it('dedupes a re-reported identical boot failure inside the toast window', () => {
    const detail = 'web boot: 1 entry did not activate\ndsh-bonk-pet: pending (waiting for service: settingsScope)'
    mocks.onPageError!({ instanceId: 'test', logPath: 'p', detail })
    mocks.onPageError!({ instanceId: 'test', logPath: 'p', detail })
    expect(mocks.toast).toHaveBeenCalledTimes(1)
    // The persisted fact still refreshes.
    expect(useInstanceStore.getState().stateOf('test').lastWebuiError?.detail).toBe(detail)
  })

  it('does not report running when the exit event precedes the launch result', async () => {
    useInstanceStore.setState({ states: {} })
    mocks.launch.mockImplementation(async () => {
      mocks.onExit!({ instanceId: 'test', pid: 124, code: 1 })
      return { pid: 124, port: 3080 }
    })
    await useInstanceStore.getState().launch('test')
    expect(useInstanceStore.getState().stateOf('test').status).toBe('error')
    expect(mocks.toast).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'success' }))
  })

  it('does not hand the launching instance own port to the preflight as occupied', async () => {
    // 2026-09-11 desktop acceptance: a fixed-port launch died on
    // 「端口 1 正在被实例 itself 使用」 because the launch context was built
    // AFTER the flip to `starting`, so the repository's portsInUse
    // preflight saw the launching instance as the occupier of its own port
    // and Rust's allocator (with its reserved-port guard) never ran.
    useInstanceStore.setState({
      instances: [
        { ...instance, autoPort: false, port: 3180 },
        { ...instance, id: 'mate', name: 'Mate', port: 3190 },
      ],
      states: { mate: { ...running, pid: 7, webUrl: 'http://localhost:3190/' } },
    })
    let sawSelfPort = true
    let sawMatePort = false
    mocks.launch.mockImplementation(async (_i, ctx: { portsInUse: Map<number, string> }) => {
      sawSelfPort = ctx.portsInUse.has(3180)
      sawMatePort = ctx.portsInUse.has(3190)
      return { pid: 555, port: 3180 }
    })
    await useInstanceStore.getState().launch('test')
    expect(sawSelfPort).toBe(false)
    expect(sawMatePort).toBe(true)
  })

  it('shows a surviving process as running and stoppable after an aborted launch', async () => {
    // R3: the backend could not confirm termination after a cancel, so it
    // kept the registration. The UI must present a *running, stoppable*
    // instance — not a failed start with no stop entry, which is how a live
    // DSH used to silently escape PHL's management.
    useInstanceStore.setState({ states: {} })
    const { KeptRunningError } = await import('@/services/repository')
    mocks.launch.mockRejectedValue(
      new KeptRunningError(4321, 3180, '启动已取消，但进程 4321 在终止后仍然存活'),
    )
    await useInstanceStore.getState().launch('test')
    const s = useInstanceStore.getState().stateOf('test')
    expect(s.status).toBe('running')
    expect(s.pid).toBe(4321)
    expect(useInstanceStore.getState().byId('test')!.port).toBe(3180)
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ kind: 'warn' }))
    // The stop entry is live: stop reaches the backend and clears the card.
    mocks.stop.mockResolvedValue(undefined)
    expect(await useInstanceStore.getState().stop('test')).toBe(true)
    expect(useInstanceStore.getState().stateOf('test').status).toBe('stopped')
  })

  it('does not resurrect a kept process whose exit preceded the launch error', async () => {
    useInstanceStore.setState({ states: {} })
    const { KeptRunningError } = await import('@/services/repository')
    mocks.launch.mockImplementation(async () => {
      mocks.onExit!({ instanceId: 'test', pid: 4321, code: 0 })
      throw new KeptRunningError(4321, 3180, 'termination unconfirmed')
    })
    await useInstanceStore.getState().launch('test')
    expect(useInstanceStore.getState().stateOf('test').status).toBe('stopped')
    expect(useInstanceStore.getState().portsInUse().has(3180)).toBe(false)
    expect(mocks.toast).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'warn' }))
  })

  it('observes a kept process exiting after the launch error', async () => {
    useInstanceStore.setState({ states: {} })
    const { KeptRunningError } = await import('@/services/repository')
    mocks.launch.mockRejectedValue(new KeptRunningError(4321, 3180, 'termination unconfirmed'))
    await useInstanceStore.getState().launch('test')
    mocks.onExit!({ instanceId: 'test', pid: 4321, code: 1 })
    expect(useInstanceStore.getState().stateOf('test').status).toBe('stopped')
    expect(useInstanceStore.getState().portsInUse().has(3180)).toBe(false)
  })

  it('keeps a durable abnormal-exit mark so a crash outlives its toast', () => {
    // Found in the 2026-09-08 desktop alpha pass: a process that reaches
    // ready and then dies folded the state back to stopped with only a
    // transient toast — the card claimed a healthy 已停止. The runtime state
    // must retain the exit facts until the next launch clears them.
    mocks.onExit!({ instanceId: 'test', pid: 123, code: 1 })
    const after = useInstanceStore.getState().stateOf('test')
    expect(after.status).toBe('stopped')
    expect(after.lastExit).toEqual(
      expect.objectContaining({ code: 1, ranFor: expect.any(Number) }),
    )
  })

  it('a clean exit leaves no abnormal mark', () => {
    mocks.onExit!({ instanceId: 'test', pid: 123, code: 0 })
    expect(useInstanceStore.getState().stateOf('test').lastExit).toBeUndefined()
  })

  it('a failed clone raises an error toast instead of swallowing the rejection', async () => {
    // Found in the 2026-09-08 desktop alpha pass: the backend refuses to
    // clone a tree containing symlinks, the store let the rejection escape
    // unhandled, and the UI silently kept showing the old count.
    mocks.cloneInstance?.mockRejectedValue(new Error('复制源包含符号链接'))
    const clone = await useInstanceStore.getState().cloneInstance('test', 'Test 2')
    expect(clone).toBeNull()
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'error', message: expect.stringContaining('符号链接') }),
    )
    expect(mocks.toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'success' }),
    )
  })

  it('marks the source cloning, absorbs a second click, and clears when done', async () => {
    // Clone copies the whole dsh-home (minutes on a heavy instance). Before
    // the pending fix the source row sat unchanged and repeat clicks stacked
    // backend busy-lock toasts.
    let release!: () => void
    mocks.cloneInstance.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ ...instance, id: 'clone-1', name: 'Test Copy', port: 3099 })
        }),
    )
    const first = useInstanceStore.getState().cloneInstance('test', 'Test Copy')
    expect(useInstanceStore.getState().cloning['test']).toBe(true)
    const second = await useInstanceStore.getState().cloneInstance('test', 'Test Copy 2')
    expect(second).toBeNull()
    expect(mocks.cloneInstance).toHaveBeenCalledTimes(1)
    release()
    await first
    expect(useInstanceStore.getState().cloning['test']).toBeUndefined()
    expect(useInstanceStore.getState().byId('clone-1')).toBeTruthy()
  })

  it('surfaces a WebUI that could not be opened at all', async () => {
    // Both halves of the contract failed — the embedded window was refused and
    // the system-browser fallback threw. The old code let the second rejection
    // vanish into a `void` call site: a button that did nothing, with no way
    // for the user to know why.
    mocks.openDshWebUi.mockResolvedValue({
      ok: false,
      reason: '内嵌窗口失败：拒绝访问；改用系统浏览器也失败：找不到处理程序',
    })
    await useInstanceStore.getState().openWebUi('test')
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'error',
        title: expect.stringContaining('无法打开'),
        message: expect.stringContaining('系统浏览器'),
      }),
    )
  })

  it('stays quiet when the WebUI opened in a window', async () => {
    mocks.openDshWebUi.mockResolvedValue({ ok: true, how: 'window' })
    await useInstanceStore.getState().openWebUi('test')
    expect(mocks.toast).not.toHaveBeenCalled()
  })
})

describe('snapshot copy operations', () => {
  const stopped = () => useInstanceStore.setState({ states: { test: { status: 'stopped' } } })

  it('does not overwrite a peer recovered while the failed restore refresh is in flight', async () => {
    stopped()
    const peer = { ...instance, id: 'peer', port: 3081, snapshotRecovery: 'pending peer cleanup' }
    const recoveredPeer = { ...peer, snapshotRecovery: undefined, versionId: 'dsh-2' }
    useInstanceStore.setState({ instances: [instance, peer] })
    mocks.listInstances.mockClear()
    let finishList!: (rows: Instance[]) => void
    mocks.listInstances.mockImplementationOnce(() => new Promise<Instance[]>((resolve) => { finishList = resolve }))
    mocks.restoreSnapshot.mockRejectedValueOnce(new Error('restore cleanup failed'))
    mocks.recoverInstanceTransactions.mockResolvedValueOnce([recoveredPeer])

    const restore = useInstanceStore.getState().restoreSnapshot(instance.id, 'snap-1')
    await vi.waitFor(() => expect(mocks.listInstances).toHaveBeenCalledOnce())
    const recovery = await retryInstanceRecovery(peer.id)
    finishList([{ ...instance, snapshotRecovery: 'pending cleanup' }, peer])
    await restore

    expect(recovery).toBe('recovered')
    expect(mocks.recoverInstanceTransactions).toHaveBeenCalledExactlyOnceWith(peer.id)
    expect(useInstanceStore.getState().byId(instance.id)?.snapshotRecovery).toBe('pending cleanup')
    expect(useInstanceStore.getState().byId(peer.id)).toMatchObject({
      snapshotRecovery: undefined, versionId: recoveredPeer.versionId,
    })
  })

  it('surfaces pending recovery after a failed restore without retrying it', async () => {
    stopped()
    mocks.listInstances.mockClear()
    mocks.listInstances.mockResolvedValueOnce([{ ...instance, snapshotRecovery: 'pending cleanup' }])
    mocks.restoreSnapshot.mockRejectedValueOnce(new Error('restore cleanup failed'))

    await useInstanceStore.getState().restoreSnapshot(instance.id, 'snap-1')

    expect(mocks.listInstances).toHaveBeenCalledOnce()
    expect(useInstanceStore.getState().byId(instance.id)?.snapshotRecovery).toBe('pending cleanup')
    expect(mocks.recoverInstanceTransactions).not.toHaveBeenCalled()
    expect(mocks.saveInstance).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith({
      kind: 'error', title: '还原快照失败', message: 'restore cleanup failed',
    })
  })

  it('keeps the restore error when refreshing recovery status also fails', async () => {
    stopped()
    mocks.listInstances.mockClear()
    const readError = new Error('status read failed')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocks.listInstances.mockRejectedValueOnce(readError)
    mocks.restoreSnapshot.mockRejectedValueOnce(new Error('restore failed'))
    try {
      await useInstanceStore.getState().restoreSnapshot(instance.id, 'snap-1')
      expect(mocks.listInstances).toHaveBeenCalledOnce()
      expect(mocks.recoverInstanceTransactions).not.toHaveBeenCalled()
      expect(useInstanceStore.getState().snapshotOps[instance.id]).toBeUndefined()
      expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({
        kind: 'error', title: '还原快照失败', message: 'restore failed',
      })
      expect(warn).toHaveBeenCalledWith('[phl] snapshot status refresh failed', readError)
    } finally {
      warn.mockRestore()
    }
  })

  it('restore marks itself busy, streams progress, and blocks a second copy', async () => {
    stopped()
    let release!: () => void
    mocks.restoreSnapshot.mockImplementation(
      (_i: unknown, _s: string, onProgress: (p: unknown) => void) => {
        onProgress({ progress: 0.5, bytesDone: 50, bytesTotal: 100 })
        return new Promise((resolve) => {
          release = () => resolve({ ...instance, plugins: [{ pluginId: 'p', version: '1', linked: true }] })
        })
      },
    )
    const run = useInstanceStore.getState().restoreSnapshot('test', 'snap-1')
    // A restore in flight is visible as pending with live byte progress.
    expect(useInstanceStore.getState().snapshotOps['test']).toBe('restore')
    expect(useInstanceStore.getState().snapshotTransfers['test']).toMatchObject({ bytesTotal: 100 })
    // A repeat click must not start a second copy (it would hit the same
    // instance lock and surface a busy error).
    await useInstanceStore.getState().restoreSnapshot('test', 'snap-1')
    expect(mocks.restoreSnapshot).toHaveBeenCalledTimes(1)
    release()
    await run
    // And the pending/progress state is cleared once it resolves.
    expect(useInstanceStore.getState().snapshotOps['test']).toBeUndefined()
    expect(useInstanceStore.getState().snapshotTransfers['test']).toBeUndefined()
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ kind: 'success' }))
  })

  it('create and restore share the one-copy-per-instance guard', async () => {
    stopped()
    let release!: () => void
    mocks.createSnapshot.mockImplementation(
      () => new Promise((resolve) => { release = () => resolve({ id: 'snap-x', label: '', createdAt: '', versionId: '', runtimeId: '', pluginCount: 0, size: 0 }) }),
    )
    const run = useInstanceStore.getState().createSnapshot('test')
    expect(useInstanceStore.getState().snapshotOps['test']).toBe('create')
    // While a create holds the instance, a restore is refused up front.
    await useInstanceStore.getState().restoreSnapshot('test', 'snap-1')
    expect(mocks.restoreSnapshot).not.toHaveBeenCalled()
    release()
    await run
  })

  it('delete marks the snapshot pending and absorbs a repeat click', async () => {
    stopped()
    let release!: () => void
    mocks.deleteSnapshot.mockImplementation(
      () => new Promise<void>((resolve) => { release = () => resolve() }),
    )
    const run = useInstanceStore.getState().deleteSnapshot('test', 'snap-1')
    expect(useInstanceStore.getState().deletingSnapshots['test:snap-1']).toBe(true)
    await useInstanceStore.getState().deleteSnapshot('test', 'snap-1')
    expect(mocks.deleteSnapshot).toHaveBeenCalledTimes(1)
    release()
    await run
    expect(useInstanceStore.getState().deletingSnapshots['test:snap-1']).toBeUndefined()
  })
})

describe('PHL 复核 · 实例列表与删除结果', () => {
  it('重复登记不会重置已运行的实例', () => {
    const store = useInstanceStore.getState()
    store.admitInstance({ ...instance })
    expect(useInstanceStore.getState().instances).toHaveLength(1)
    expect(store.stateOf(instance.id)).toEqual(running)
  })

  it('切换数据目录时隔离同名实例，读取失败仍可重试', async () => {
    const { root } = useSettingsStore.getState()
    const store = useInstanceStore.getState()
    try {
      useSettingsStore.setState({ root: 'D:/second-root' })
      mocks.listInstances.mockRejectedValueOnce(new Error('无法读取'))
      await expect(store.reload()).rejects.toThrow('无法读取')
      expect(store.byId(instance.id)).toBeUndefined()
      mocks.listInstances.mockResolvedValueOnce([{ ...instance, name: '新目录' }])
      await store.load()
      expect(store.byId(instance.id)?.name).toBe('新目录')
      expect(store.stateOf(instance.id).status).toBe('stopped')
    } finally {
      useSettingsStore.setState({ root })
    }
  })

  it('旧目录迟到的用量结果不会覆盖新目录下同 ID 的实例', async () => {
    const { root } = useSettingsStore.getState()
    const store = useInstanceStore.getState()
    let finish!: (bytes: number) => void
    mocks.measureDiskUsage.mockImplementationOnce(() => new Promise<number>((resolve) => { finish = resolve }))
    const measuring = store.measureDiskUsage()
    try {
      useSettingsStore.setState({ root: 'D:/another' })
      mocks.listInstances.mockResolvedValueOnce([{ ...instance, diskUsage: 42 }])
      await store.reload()
      finish(9000)
      await measuring
      expect(store.byId(instance.id)?.diskUsage).toBe(42)
    } finally {
      useSettingsStore.setState({ root })
    }
  })

  it('重复加载共用读取，未改动的实例服从磁盘增删', async () => {
    const store = useInstanceStore.getState()
    store.setFocus(instance.id)
    mocks.listInstances.mockClear().mockResolvedValueOnce([{ ...instance, id: 'another' }])
    const refresh = store.reload()
    await Promise.all([store.load(), refresh])
    expect(mocks.listInstances).toHaveBeenCalledOnce()
    expect(store.byId(instance.id)).toBeUndefined()
    expect(store.byId('another')).toBeDefined()
    expect(useInstanceStore.getState().focusId).toBeNull()
  })

  it('刷新保留正在保存的改名，同时接收磁盘上的插件和恢复状态', async () => {
    let finish!: () => void
    mocks.saveInstance.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
    const plugins = [{ pluginId: 'plugin', version: '1.0.0', enabled: true }]
    mocks.listInstances.mockResolvedValueOnce([{ ...instance, plugins, snapshotRecovery: 'pending' }])
    const store = useInstanceStore.getState()
    const save = store.updateInstance(instance.id, { name: '正在保存' })
    await store.reload()
    const row = store.byId(instance.id)
    finish()
    await save
    expect(row).toMatchObject({ name: '正在保存', plugins, snapshotRecovery: 'pending' })
  })

  it('刷新读到了中间值时，再次改回原名的结果仍然优先', async () => {
    let finish!: (records: Instance[]) => void
    mocks.listInstances.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const store = useInstanceStore.getState()
    const read = store.reload()
    await store.updateInstance(instance.id, { name: '中间值' })
    await store.updateInstance(instance.id, { name: instance.name })
    finish([{ ...instance, name: '中间值', note: '来自磁盘' }])
    await read
    expect(store.byId(instance.id)).toMatchObject({ name: instance.name, note: '来自磁盘' })
  })

  it('两次刷新乱序完成时，旧请求不覆盖新结果', async () => {
    let finish!: (records: Instance[]) => void
    const older = new Promise<Instance[]>((resolve) => { finish = resolve })
    const copy = { ...instance, id: 'trial' }
    mocks.listInstances.mockReturnValueOnce(older).mockResolvedValueOnce([instance, copy])
    const store = useInstanceStore.getState()
    const first = store.reload()
    await store.reload()
    expect(store.byId('trial')).toBeDefined()
    finish([instance])
    await first
    expect(store.byId('trial')).toBeDefined()
  })

  it('刷新期间已登记的副本应保留在当前根目录的列表中', async () => {
    let finish!: (records: Instance[]) => void
    mocks.listInstances.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const store = useInstanceStore.getState()
    const request = store.reload()
    store.admitInstance({ ...instance, id: 'trial' })
    finish([instance])
    await request
    expect(store.byId('trial')).toBeDefined()
  })

  it('后端拒绝删除时，调用方能区分失败和成功', async () => {
    useInstanceStore.setState({ states: {} })
    const store = useInstanceStore.getState()
    mocks.deleteInstance.mockRejectedValueOnce(new Error('目录占用')).mockResolvedValueOnce(undefined)
    const failed = await store.deleteInstance(instance.id)
    expect(store.byId(instance.id)).toBeDefined()
    const succeeded = await store.deleteInstance(instance.id)
    expect(store.byId(instance.id)).toBeUndefined()
    expect(failed).toBe(false)
    expect(succeeded).toBe(true)
  })
})

it('PHL 复核 · 刷新前读到的旧名称，不应随下次收藏写回', async () => {
  let finish!: (records: Instance[]) => void
  mocks.listInstances.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  const store = useInstanceStore.getState()
  const request = store.reload()
  expect(await store.updateInstance(instance.id, { name: '新名称' })).toBe(true)
  expect(mocks.saveInstance.mock.calls[0][0].name).toBe('新名称')
  finish([{ ...instance, diskUsage: 1234 }])
  await request
  expect(store.byId(instance.id)?.diskUsage).toBe(1234)
  expect(await store.updateInstance(instance.id, { favorite: true })).toBe(true)
  expect(mocks.saveInstance.mock.calls[1][0]).toMatchObject({ name: '新名称', favorite: true })
})

describe('PHL 复核 · 刷新与删除', () => {
  it('已成功删除的实例不应被之前发起的刷新重新放回列表', async () => {
    useInstanceStore.setState({ states: {} })
    const store = useInstanceStore.getState()
    let resolve!: (items: Instance[]) => void
    mocks.listInstances.mockImplementationOnce(() => new Promise<Instance[]>((r) => { resolve = r }))
    const pending = store.reload()
    mocks.deleteInstance.mockResolvedValueOnce(undefined)
    await store.deleteInstance('test')
    expect(store.byId('test')).toBeUndefined()
    resolve([instance])
    await pending
    expect(store.byId('test')).toBeUndefined()
  })
})
