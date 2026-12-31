import { tr } from '@/i18n'
import { repository, Cancelled, KeptRunningError, LaunchError } from '@/services'
import { isDesktop, openDshWebUi, onInstanceExited, onWebuiPageError, type WebUiOpenResult } from '@/lib/desktop'
import { parseThrownError } from '@/lib/errorCodes'
import { interpretBootFailure } from '@/lib/webuiBootFailure'
import type { InstanceRuntimeState, LaunchPhase } from '@/types'
import { MIN_WEB_PORT } from '@/lib/ports'
import { catalogState } from './storeRefs'
import { useUIStore } from './uiStore'
import { useSettingsStore } from './settingsStore'
import type { InstanceGet, InstanceSet, LaunchOptions } from './instanceTypes'

/** The resting state of every instance row. Shared with the CRUD store. */
export const STOPPED: InstanceRuntimeState = { status: 'stopped' }

/**
 * Start/stop/exit-event handling for the instance store.
 *
 * Extracted from `instanceStore` to separate the process-lifecycle concerns
 * (launching and killing DSH children, tracking their exit state, and the
 * auto-open flow) from the CRUD and persistence concerns that remain there.
 *
 * Ownership is explicit:
 * - `launchControllers`: abort handles for in-flight launches; the store's
 *   `cancelLaunch` reaches into this map. Each launch clears its own entry in
 *   `finally`; nothing resets them on reload (a launch in flight across a
 *   root switch is prevented by that flow's busy guard instead).
 * - `exitedDuringStop`: marks an instance whose process died while its
 *   `stop()` call was pending; that is the normal case, and `stop()` checks
 *   the mark before treating a rejected call as a failure.
 * - `exitedDuringLaunch`: holds the (pid, code) of a process that died
 *   before `launch()` resolved successfully. The launch flow checks this
 *   after the repository returns so a "launch succeeded" UI transition is
 *   never shown for a process that was already dead on arrival.
 * - The `onInstanceExited` subscription is bound exactly once per session
 *   (`exitListenerBound`): zustand's `set`/`get` are stable across reloads,
 *   so the handler keeps addressing the live state after a root change and
 *   re-binding would double-stack the toast/banking path.
 *
 * The exit handler itself is the one event every process can fire: the Rust
 * watcher emits it when a child dies, and it folds the UI state back to
 * stopped (banking runtime when applicable). A manual stop resolves the state
 * before the event arrives, so the handler detects the `stopping` status and
 * marks the id in `exitedDuringStop` instead of double-banking.
 */
export function createLifecycleActions(
  set: InstanceSet,
  get: InstanceGet,
) {
  const launchControllers = new Map<string, AbortController>()
  const pendingLaunches = new Map<string, Promise<void>>()
  const pendingStops = new Map<string, Promise<boolean>>()
  const pendingRestarts = new Map<string, Promise<boolean>>()
  let stopGeneration = 0
  let pendingStopAll: Promise<string[]> | undefined
  const exitedDuringStop = new Set<string>()
  const exitedDuringLaunch = new Map<string, { pid: number; code: number | null }>()
  let exitListenerBound = false
  let pageErrorListenerBound = false
  /** Dedupe for the page-error toast: same card, same instance, 10s window. */
  const lastPageError = new Map<string, { detail: string; at: number }>()

  function bindExitListener(): void {
    if (exitListenerBound || !isDesktop) return
    exitListenerBound = true
    void onInstanceExited(({ instanceId, pid, code }) => {
      const state = get().stateOf(instanceId)
      if (state.status === 'starting') {
        exitedDuringLaunch.set(instanceId, { pid, code })
        return
      }
      if (state.pid !== undefined && state.pid !== pid) return
      if (state.status !== 'running' && state.status !== 'stopping') return
      if (state.status === 'stopping') {
        exitedDuringStop.add(instanceId)
        return
      }
      const crashed = code !== 0
      const ranFor = state.startedAt ? Math.floor((Date.now() - state.startedAt) / 1000) : 0
      set((s) => ({
        states: {
          ...s.states,
          [instanceId]: crashed
            ? { status: 'stopped', lastExit: { code: code ?? null, at: Date.now(), ranFor } }
            : STOPPED,
        },
      }))
      const instance = get().byId(instanceId)
      if (instance && !state.safeMode && ranFor > 0) {
        get().updateInstance(instanceId, {
          totalRuntime: instance.totalRuntime + ranFor,
          lastRunAt: new Date().toISOString(),
        })
      }
      if (crashed) {
        useUIStore.getState().toast({
          kind: 'error',
          title: tr('{0} 进程异常退出', instance?.name ?? instanceId),
          message: tr('退出码 {0}。日志在实例目录的 logs/ 下。', code ?? tr('未知')),
          action: { label: tr('故障排查'), run: () => useUIStore.getState().push({ name: 'instance', id: instanceId }) },
        })
      } else {
        useUIStore.getState().toast({ kind: 'info', title: tr('{0} 已退出', instance?.name ?? instanceId) })
      }
    })
  }

  /**
   * The page said the plugins did not load while the process is still alive.
   * Neither the launch flow (the process *did* start) nor the exit watcher
   * (it has not exited) can see this — without this listener PHL would report
   * 「运行中」 over a WebUI that shows nothing but a failure card. The toast
   * names the plugins and the missing services; the state keeps the fact on
   * the card after the toast fades; the log itself is already on disk beside
   * the launch logs (written by the shell probe).
   */
  function bindPageErrorListener(): void {
    if (pageErrorListenerBound || !isDesktop) return
    pageErrorListenerBound = true
    void onWebuiPageError(({ instanceId, logPath, detail }) => {
      const reading = interpretBootFailure(detail)
      set((s) => {
        const prev = s.states[instanceId] ?? { status: 'stopped' as const }
        return {
          states: {
            ...s.states,
            [instanceId]: {
              ...prev,
              lastWebuiError: { at: Date.now(), ...reading, logPath, detail },
            },
          },
        }
      })
      const now = Date.now()
      const seen = lastPageError.get(instanceId)
      if (seen && seen.detail === detail && now - seen.at < 10_000) return
      lastPageError.set(instanceId, { detail, at: now })
      const instance = get().byId(instanceId)
      useUIStore.getState().toast({
        kind: 'error',
        duration: 12_000,
        title: tr('「{0}」{1}', instance?.name ?? instanceId, reading.headline),
        message: [...reading.causes.slice(0, 3), reading.hint].join('\n'),
        action: { label: tr('故障排查'), run: () => useUIStore.getState().push({ name: 'instance', id: instanceId }) },
      })
    })
  }

  async function performLaunch(id: string, options?: LaunchOptions) {
    const instance = get().byId(id)
    if (!instance) return
    const current = get().stateOf(id).status
    if (current === 'starting' || current === 'running' || current === 'stopping') return

    const catalog = catalogState()
    const ui = useUIStore.getState()
    const controller = new AbortController()
    launchControllers.set(id, controller)
    exitedDuringLaunch.delete(id)

    const patch = (s: InstanceRuntimeState) => set((cur) => ({ states: { ...cur.states, [id]: s } }))
    set({ focusId: id })
    const launchTarget =
      instance.autoPort && instance.port < MIN_WEB_PORT
        ? { ...instance, port: get().suggestPort() }
        : instance
    const safeMode = options?.safeMode === true
    const ctx = {
      version: catalog.versionById(instance.versionId),
      runtime: catalog.runtimeById(instance.runtimeId),
      portsInUse: get().portsInUse(),
      ...(safeMode ? { safeMode } : {}),
    }
    const launchState = safeMode ? { safeMode, activePort: launchTarget.port } : {}
    let lastPhase: LaunchPhase | undefined
    patch({ ...launchState, status: 'starting', progress: 0, phase: 'resolve-version' })

    try {
      const outcome = await repository.launch(
        launchTarget,
        ctx,
        (p) => {
          lastPhase = p.phase
          patch({ ...launchState, status: 'starting', phase: p.phase, progress: p.progress })
        },
        controller.signal,
      )

      const exited = exitedDuringLaunch.get(id)
      if (exited?.pid === outcome.pid) {
        throw new LaunchError(
          tr('进程在启动完成前退出'),
          tr('退出码 {0}，请查看实例 logs/ 下的日志。', exited.code ?? tr('未知')),
        )
      }

      patch({
        ...(safeMode ? { safeMode, activePort: outcome.port } : {}),
        status: 'running',
        progress: 1,
        pid: outcome.pid,
        startedAt: Date.now(),
        webUrl: outcome.webUrl,
      })
      if (!safeMode) get().updateInstance(id, { lastRunAt: new Date().toISOString(), port: outcome.port })
      const autoOpen = isDesktop && (options?.autoOpenWebUi ?? useSettingsStore.getState().autoOpenWebUi)
      if (autoOpen) void get().openWebUi(id)
      ui.toast({
        kind: 'success',
        title: `${instance.name} ${safeMode ? tr('安全模式已就绪') : tr('已就绪')}`,
        message: autoOpen ? tr('WebUI 已在独立窗口打开') : tr('WebUI 运行在 localhost:{0}', outcome.port),
        action: { label: tr('打开'), run: () => void get().openWebUi(id) },
      })
    } catch (err) {
      if (err instanceof KeptRunningError) {
        const exited = exitedDuringLaunch.get(id)
        if (exited?.pid === err.pid) {
          patch(exited.code === 0 ? STOPPED : {
            status: 'stopped',
            lastExit: { code: exited.code, at: Date.now(), ranFor: 0 },
          })
          ui.toast({ kind: 'info', title: tr('{0} 已确认退出', instance.name) })
          return
        }
        patch({
          ...(safeMode ? { safeMode, activePort: err.port } : {}),
          status: 'running', progress: 1, pid: err.pid, startedAt: Date.now(),
        })
        if (!safeMode) get().updateInstance(id, { port: err.port, lastRunAt: new Date().toISOString() })
        ui.toast({
          kind: 'warn',
          title: tr('{0} 未能确认退出，已保留为运行中', instance.name),
          message: tr('{0} 端口 {1} 仍被占用；可直接重试停止。', err.detail, err.port),
          duration: 9000,
          action: { label: tr('停止'), run: () => void get().stop(id) },
        })
      } else if (err instanceof Cancelled) {
        patch(STOPPED)
        ui.toast({ kind: 'info', title: tr('已取消启动 {0}', instance.name) })
      } else if (err instanceof LaunchError) {
        patch({
          ...(safeMode ? { safeMode } : {}),
          status: 'error',
          phase: lastPhase,
          error: { title: err.title, detail: err.detail, hint: err.hint, code: err.code },
        })
        ui.toast({
          kind: 'error',
          title: tr('{0} 启动失败', instance.name),
          message: err.title,
          action: { label: tr('故障排查'), run: () => ui.push({ name: 'instance', id }) },
        })
      } else {
        const parsed = parseThrownError(err)
        patch({
          ...(safeMode ? { safeMode } : {}),
          status: 'error',
          phase: lastPhase,
          error: { title: tr('未知错误'), detail: parsed.message, code: parsed.code ?? undefined },
        })
        ui.toast({
          kind: 'error',
          title: tr('{0} 启动失败', instance.name),
          action: { label: tr('故障排查'), run: () => ui.push({ name: 'instance', id }) },
        })
      }
    } finally {
      launchControllers.delete(id)
      exitedDuringLaunch.delete(id)
    }
  }

  async function performStop(id: string): Promise<boolean> {
    const instance = get().byId(id)
    if (!instance) return true
    const state = get().stateOf(id)
    if (state.status !== 'running') return state.status === 'stopped' || state.status === 'error'

    const ranFor = state.startedAt ? Math.floor((Date.now() - state.startedAt) / 1000) : 0
    set((cur) => ({ states: { ...cur.states, [id]: { ...state, status: 'stopping' } } }))

    const controller = new AbortController()
    exitedDuringStop.delete(id)
    try {
      await repository.stop(instance, controller.signal)
    } catch (err) {
      if (!exitedDuringStop.has(id)) {
          set((cur) => ({ states: { ...cur.states, [id]: {
            ...state,
            error: { title: tr('停止失败'), detail: parseThrownError(err).message, hint: tr('请查看日志后重试停止。') },
          } } }))
        useUIStore.getState().toast({
          kind: 'error',
          title: tr('{0} 停止失败', instance.name),
          message: parseThrownError(err).message,
        })
        return false
      }
    } finally {
      exitedDuringStop.delete(id)
    }

    const current = get().byId(id)
    if (current && !state.safeMode) {
      // Saving run history takes the same instance lock as launch.
      await get().updateInstance(id, {
        totalRuntime: current.totalRuntime + ranFor,
        lastRunAt: new Date().toISOString(),
      })
    }
    set((cur) => ({ states: { ...cur.states, [id]: STOPPED } }))
    useUIStore.getState().toast({ kind: 'info', title: tr('{0} 已停止', instance.name) })
    return true
  }

  return {
    restarting: {},
    stoppingAll: false,

    async launch(id: string, options?: LaunchOptions) {
      if (get().stoppingAll || get().restarting[id]) return
      const pending = pendingLaunches.get(id)
      if (pending) return pending
      const operation = performLaunch(id, options)
      pendingLaunches.set(id, operation)
      try {
        await operation
      } finally {
        pendingLaunches.delete(id)
      }
    },

    async stop(id: string) {
      const pending = pendingStops.get(id)
      if (pending) return pending
      const operation = performStop(id)
      pendingStops.set(id, operation)
      try {
        return await operation
      } finally {
        pendingStops.delete(id)
      }
    },

    async restart(id: string): Promise<boolean> {
      if (get().stoppingAll) return false
      const pending = pendingRestarts.get(id)
      if (pending) return pending
      const status = get().stateOf(id).status
      if (status === 'starting' || status === 'stopping' || !get().byId(id)) return false
      const generation = stopGeneration
      set((state) => ({ restarting: { ...state.restarting, [id]: true } }))
      const operation = (async () => {
        if (!(await get().stop(id)) || generation !== stopGeneration) return false
        await performLaunch(id)
        const state = get().stateOf(id)
        return state.status === 'running' && (!isDesktop || !!state.webUrl)
      })()
      pendingRestarts.set(id, operation)
      try {
        return await operation
      } finally {
        pendingRestarts.delete(id)
        set((state) => {
          const restarting = { ...state.restarting }
          delete restarting[id]
          return { restarting }
        })
      }
    },

    stopAll(): Promise<string[]> {
      if (pendingStopAll) return pendingStopAll
      stopGeneration += 1
      // Publish the shared operation before notifying store subscribers.
      pendingStopAll = Promise.resolve().then(async () => {
        for (const controller of launchControllers.values()) controller.abort()
        await Promise.allSettled([...pendingLaunches.values(), ...pendingRestarts.values(), ...pendingStops.values()])
        const running = get().instances.filter((instance) => get().stateOf(instance.id).status === 'running')
        await Promise.all(running.map((instance) => get().stop(instance.id)))
        return get().instances.filter((instance) => {
          const status = get().stateOf(instance.id).status
          return status === 'running' || status === 'starting' || status === 'stopping'
        }).map((instance) => instance.id)
      }).finally(() => {
        pendingStopAll = undefined
        set({ stoppingAll: false })
      })
      set({ stoppingAll: true })
      return pendingStopAll
    },

    /** Called from `load()`; the latches make repeat calls no-ops. */
    ensureExitListener: () => {
      bindExitListener()
      bindPageErrorListener()
    },


    cancelLaunch(id: string) {
      launchControllers.get(id)?.abort()
    },


    toggle(id: string) {
      const status = get().stateOf(id).status
      if (status === 'running') void get().stop(id)
      else if (status === 'starting') get().cancelLaunch(id)
      else void get().launch(id)
    },

    async openWebUi(id: string): Promise<WebUiOpenResult> {
      const instance = get().byId(id)
      if (!instance) return { ok: false, reason: tr('实例不存在') }
      const state = get().states[id]
      const url = state?.webUrl ?? `http://localhost:${state?.activePort ?? instance.port}`
      try {
        const port = Number(new URL(url).port)
        if (port > 0 && port < MIN_WEB_PORT) {
          useUIStore.getState().toast({
            kind: 'warn',
            title: tr('{0} 的 WebUI 端口 {1} 无法在浏览器中打开', instance.name, port),
            message: tr('这是浏览器封锁的保留端口。停止实例后重新启动，会自动换用可用端口。'),
            duration: 9000,
            action: { label: tr('停止'), run: () => void get().stop(id) },
          })
          return { ok: false, reason: tr('WebUI 使用了浏览器封锁的端口 {0}，请停止实例后重新启动。', port) }
        }
      } catch {
        // Unparseable URL: let the open itself surface the failure as before.
      }
      const result = await openDshWebUi(id, url, instance.name)
      if (!result.ok) {
        useUIStore.getState().toast({
          kind: 'error',
          title: tr('无法打开 {0} 的 WebUI', instance.name),
          message: result.reason,
          duration: 8000,
        })
      }
      return result
    },
  }
}
