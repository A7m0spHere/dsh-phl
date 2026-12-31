import { tr, useLanguage } from '@/i18n'
import { useEffect } from 'react'
import { desktop, hideToTray, onTrayRequest, updateTray, type Unlisten } from '@/lib/desktop'
import { parseThrownError } from '@/lib/errorCodes'
import { setupIsBusy, useSetupStore } from '@/features/setup/setupStore'
import { useInstanceStore, useSettingsStore, useUIStore, useViewStore } from '@/stores'

export function useDesktopWindowLifecycle() {
  const language = useLanguage()
  const running = useInstanceStore((s) => Object.values(s.states).filter((state) => state.status === 'running').length)
  const busy = useInstanceStore((s) => Object.values(s.states).some((state) => state.status === 'starting' || state.status === 'stopping'))

  useEffect(() => {
    void updateTray(running, busy, language).catch((err) => console.warn('[phl] tray update failed', err))
  }, [running, busy, language])

  useEffect(() => {
    if (!desktop.isDesktop) return
    let disposed = false
    let handling = false
    const unlisten: Unlisten[] = []
    const attach = (subscription: Promise<Unlisten>) => void subscription.then((cleanup) => {
      if (disposed) cleanup()
      else unlisten.push(cleanup)
    }, (err) => console.warn('[phl] window event subscription failed', err))
    const run = async (action: () => Promise<void>) => {
      if (handling) return
      handling = true
      try { await action() } catch (err) {
        useUIStore.getState().toast({ kind: 'error', title: tr('窗口操作失败'), message: parseThrownError(err).message })
      } finally { handling = false }
    }
    const showProcesses = () => {
      const view = useViewStore.getState()
      view.setInstanceView('processes')
      view.setInstanceFilter('all')
      view.setInstanceQuery('')
      useUIStore.getState().navigate({ name: 'instances' })
    }

    attach(desktop.onCloseRequested((quit) => void run(async () => {
      const settings = useSettingsStore.getState()
      const ui = useUIStore.getState()
      if (!quit && settings.minimizeToTray && await hideToTray().catch(() => false)) return
      if (setupIsBusy(useSetupStore.getState().status)) {
        ui.toast({ kind: 'info', title: tr('请先取消实例创建，等待当前操作结束后再退出') })
        return
      }
      const instances = useInstanceStore.getState()
      const active = instances.instances.filter((instance) => {
        const status = instances.states[instance.id]?.status
        return status === 'running' || status === 'starting' || status === 'stopping'
      })
      const ok = await ui.confirm({
        title: tr('退出 PHL'),
        message: !active.length ? tr('确定要退出 PHL 吗？') : settings.closeStopsInstances
          ? tr('将结束 {0} 个实例的运行或启动操作。', active.length)
          : tr('将按当前设置保留 {0} 个实例的进程。', active.length),
        detail: active.length ? active.map((instance) => `${instance.name}  :${instances.states[instance.id]?.activePort ?? instance.port}`).join('\n') : undefined,
        confirmLabel: tr('退出'),
        tone: active.length && settings.closeStopsInstances ? 'danger' : 'default',
      })
      if (!ok) return
      if (settings.closeStopsInstances && (await instances.stopAll()).length) return
      await instances.flushWrites()
      await desktop.exit()
    })))

    attach(onTrayRequest((action) => {
      if (action === 'view') showProcesses()
      if (action === 'stop') void run(async () => {
        showProcesses()
        const ok = await useUIStore.getState().confirm({
          title: tr('停止全部实例'), message: tr('将停止正在运行的 DSH，并取消仍在启动的实例。'),
          confirmLabel: tr('全部停止'), tone: 'danger',
        })
        if (ok) await useInstanceStore.getState().stopAll()
      })
    }))

    return () => {
      disposed = true
      unlisten.forEach((cleanup) => cleanup())
    }
  }, [])
}
