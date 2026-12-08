import { repository, Cancelled, KeptRunningError, LaunchError } from '@/services'
import { isDesktop, openDshWebUi, onInstanceExited, onWebuiPageError, revealPath, type WebUiOpenResult } from '@/lib/desktop'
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

type LaunchAttempt = {
  controller: AbortController
  exits: Map<number, number | null>
  promise?: Promise<void>
}

type StopAttempt = {
  exited: boolean
  promise?: Promise<boolean>
}

type InstanceOperation = {
  launch?: LaunchAttempt
  stop?: StopAttempt
  restart?: Promise<boolean>
}

export function createLifecycleActions(set: InstanceSet, get: InstanceGet) {
  const operations = new Map<string, InstanceOperation>()
  let stopGeneration = 0
  let stoppingAll: Promise<string[]> | undefined
  let exitListenerBound = false
  let pageErrorListenerBound = false
  /** Dedupe for the page-error toast: same card, same instance, 10s window. */
  const lastPageError = new Map<string, { detail: string; at: number }>()

  function operationFor(id: string): InstanceOperation {
    const existing = operations.get(id)
    if (existing) return existing
    const operation = {}
    operations.set(id, operation)
    return operation
  }

  function releaseIfIdle(id: string, operation: InstanceOperation): void {
    if (!operation.launch && !operation.stop && !operation.restart) operations.delete(id)
  }

  function bindExitListener(): void {
    if (exitListenerBound || !isDesktop) return
    exitListenerBound = true
    void onInstanceExited(({ instanceId, pid, code }) => {
      const state = get().stateOf(instanceId)
      if (state.status === 'starting') {
        operations.get(instanceId)?.launch?.exits.set(pid, code)
        return
      }
      if (state.pid !== undefined && state.pid !== pid) return
      if (state.status !== 'running' && state.status !== 'stopping') return
      if (state.status === 'stopping') {
        const attempt = operations.get(instanceId)?.stop
        if (attempt) attempt.exited = true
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
          title: `${instance?.name ?? instanceId} 进程异常退出`,
          message: `退出码 ${code ?? '未知'}。日志在实例目录的 logs/ 下。`,
        })
      } else {
        useUIStore.getState().toast({ kind: 'info', title: `${instance?.name ?? instanceId} 已退出` })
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
        title: `「${instance?.name ?? instanceId}」${reading.headline}`,
        message: [...reading.causes.slice(0, 3), reading.hint].join('\n'),
        action: { label: '查看报错日志', run: () => void revealPath(logPath) },
      })
    })
  }

  async function performLaunch(id: string, attempt: LaunchAttempt, options?: LaunchOptions) {
    const instance = get().byId(id)
    if (!instance) return
    const current = get().stateOf(id).status
    if (current === 'starting' || current === 'running' || current === 'stopping') return

    const catalog = catalogState()
    const ui = useUIStore.getState()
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
          if (operations.get(id)?.launch !== attempt || get().stateOf(id).status !== 'starting') return
          lastPhase = p.phase
          patch({ ...launchState, status: 'starting', phase: p.phase, progress: p.progress })
        },
        attempt.controller.signal,
      )

      const exitCode = attempt.exits.get(outcome.pid)
      if (exitCode !== undefined) {
        throw new LaunchError(
          '进程在启动完成前退出',
          `退出码 ${exitCode ?? '未知'}，请查看实例 logs/ 下的日志。`,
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
        title: `${instance.name} ${safeMode ? '安全模式已就绪' : '已就绪'}`,
        message: autoOpen ? 'WebUI 已在独立窗口打开' : `WebUI 运行在 localhost:${outcome.port}`,
        action: { label: '打开', run: () => void get().openWebUi(id) },
      })
    } catch (err) {
      if (err instanceof KeptRunningError) {
        const exitCode = attempt.exits.get(err.pid)
        if (exitCode !== undefined) {
          patch(exitCode === 0 ? STOPPED : {
            status: 'stopped',
            lastExit: { code: exitCode, at: Date.now(), ranFor: 0 },
          })
          ui.toast({ kind: 'info', title: `${instance.name} 已确认退出` })
          return
        }
        patch({
          ...(safeMode ? { safeMode, activePort: err.port } : {}),
          status: 'running', progress: 1, pid: err.pid, startedAt: Date.now(),
        })
        if (!safeMode) get().updateInstance(id, { port: err.port, lastRunAt: new Date().toISOString() })
        ui.toast({
          kind: 'warn',
          title: `${instance.name} 未能确认退出，已保留为运行中`,
          message: `${err.detail} 端口 ${err.port} 仍被占用；可直接重试停止。`,
          duration: 9000,
          action: { label: '停止', run: () => void get().stop(id) },
        })
      } else if (err instanceof Cancelled) {
        patch(STOPPED)
        ui.toast({ kind: 'info', title: `已取消启动 ${instance.name}` })
      } else if (err instanceof LaunchError) {
        patch({
          ...(safeMode ? { safeMode } : {}),
          status: 'error',
          phase: lastPhase,
          error: { title: err.title, detail: err.detail, hint: err.hint, code: err.code },
        })
        ui.toast({
          kind: 'error',
          title: `${instance.name} 启动失败`,
          message: err.title,
          action: { label: '查看', run: () => ui.push({ name: 'instance', id }) },
        })
      } else {
        const parsed = parseThrownError(err)
        patch({
          ...(safeMode ? { safeMode } : {}),
          status: 'error',
          phase: lastPhase,
          error: { title: '未知错误', detail: parsed.message, code: parsed.code ?? undefined },
        })
      }
    }
  }

  function startLaunch(id: string, options?: LaunchOptions) {
    const operation = operationFor(id)
    if (operation.launch) return operation.launch.promise
    const attempt: LaunchAttempt = { controller: new AbortController(), exits: new Map() }
    operation.launch = attempt
    attempt.promise = performLaunch(id, attempt, options).finally(() => {
      delete operation.launch
      releaseIfIdle(id, operation)
    })
    return attempt.promise
  }

  async function performStop(id: string, attempt: StopAttempt): Promise<boolean> {
    const instance = get().byId(id)
    if (!instance) return true
    const state = get().stateOf(id)
    if (state.status !== 'running') return state.status === 'stopped' || state.status === 'error'

    const ranFor = state.startedAt ? Math.floor((Date.now() - state.startedAt) / 1000) : 0
    set((cur) => ({ states: { ...cur.states, [id]: { ...state, status: 'stopping' } } }))

    const controller = new AbortController()
    try {
      await repository.stop(instance, controller.signal)
    } catch (err) {
      if (!attempt.exited) {
        set((cur) => ({
          states: {
            ...cur.states,
            [id]: { ...state, error: { title: '停止失败', detail: parseThrownError(err).message, hint: '请查看日志后重试停止。' } },
          },
        }))
        useUIStore.getState().toast({
          kind: 'error',
          title: `${instance.name} 停止失败`,
          message: parseThrownError(err).message,
        })
        return false
      }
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
    useUIStore.getState().toast({ kind: 'info', title: `${instance.name} 已停止` })
    return true
  }

  return {
    restarting: {},
    stoppingAll: false,

    async launch(id: string, options?: LaunchOptions) {
      if (get().stoppingAll || get().restarting[id]) return
      await startLaunch(id, options)
    },

    async stop(id: string) {
      const operation = operationFor(id)
      if (operation.stop) return operation.stop.promise ?? false
      const attempt: StopAttempt = { exited: false }
      operation.stop = attempt
      attempt.promise = performStop(id, attempt).finally(() => {
        delete operation.stop
        releaseIfIdle(id, operation)
      })
      return attempt.promise
    },

    async restart(id: string): Promise<boolean> {
      if (get().stoppingAll) return false
      const existing = operations.get(id)?.restart
      if (existing) return existing
      const status = get().stateOf(id).status
      if (status === 'starting' || status === 'stopping' || !get().byId(id)) return false
      const generation = stopGeneration
      const operation = operationFor(id)
      set((state) => ({ restarting: { ...state.restarting, [id]: true } }))
      const restart = (async () => {
        if (!(await get().stop(id)) || generation !== stopGeneration) return false
        await startLaunch(id)
        const state = get().stateOf(id)
        return state.status === 'running' && (!isDesktop || !!state.webUrl)
      })()
      operation.restart = restart
      try {
        return await restart
      } finally {
        delete operation.restart
        releaseIfIdle(id, operation)
        set((state) => {
          const restarting = { ...state.restarting }
          delete restarting[id]
          return { restarting }
        })
      }
    },

    stopAll(): Promise<string[]> {
      if (stoppingAll) return stoppingAll
      const activeIds = () => get().instances.filter(({ id }) => {
        const status = get().stateOf(id).status
        return status === 'running' || status === 'starting' || status === 'stopping'
      }).map(({ id }) => id)
      stopGeneration += 1
      stoppingAll = Promise.resolve().then(async () => {
        const pending = [...operations.values()].flatMap(({ launch, restart, stop }) => {
          launch?.controller.abort()
          return [launch?.promise, restart, stop?.promise]
        })
        await Promise.allSettled(pending)
        await Promise.all(activeIds().filter((id) => get().stateOf(id).status === 'running').map(get().stop))
        return activeIds()
      }).finally(() => {
        stoppingAll = undefined
        set({ stoppingAll: false })
      })
      set({ stoppingAll: true })
      return stoppingAll
    },

    /** Called from `load()`; the latches make repeat calls no-ops. */
    ensureExitListener: () => {
      bindExitListener()
      bindPageErrorListener()
    },


    cancelLaunch(id: string) {
      operations.get(id)?.launch?.controller.abort()
    },


    toggle(id: string) {
      const status = get().stateOf(id).status
      if (status === 'running') void get().stop(id)
      else if (status === 'starting') get().cancelLaunch(id)
      else void get().launch(id)
    },

    async openWebUi(id: string): Promise<WebUiOpenResult> {
      const instance = get().byId(id)
      if (!instance) return { ok: false, reason: '实例不存在' }
      const state = get().states[id]
      const url = state?.webUrl ?? `http://localhost:${state?.activePort ?? instance.port}`
      try {
        const port = Number(new URL(url).port)
        if (port > 0 && port < MIN_WEB_PORT) {
          useUIStore.getState().toast({
            kind: 'warn',
            title: `${instance.name} 的 WebUI 端口 ${port} 无法在浏览器中打开`,
            message: '这是浏览器封锁的保留端口。停止实例后重新启动，会自动换用可用端口。',
            duration: 9000,
            action: { label: '停止', run: () => void get().stop(id) },
          })
          return { ok: false, reason: `WebUI 使用了浏览器封锁的端口 ${port}，请停止实例后重新启动。` }
        }
      } catch {
        // Unparseable URL: let the open itself surface the failure as before.
      }
      const result = await openDshWebUi(id, url, instance.name)
      if (!result.ok) {
        useUIStore.getState().toast({
          kind: 'error',
          title: `无法打开 ${instance.name} 的 WebUI`,
          message: result.reason,
          duration: 8000,
        })
      }
      return result
    },
  }
}
