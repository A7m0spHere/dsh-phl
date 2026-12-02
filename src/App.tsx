import { parseThrownError } from '@/lib/errorCodes'
import { useEffect, useRef, useState } from 'react'
import { MotionConfig } from 'motion/react'
import { desktop, migrationStatus } from '@/lib/desktop'
import { startTaskPolling } from '@/stores/taskStore'
import { shortcutById, useGlobalShortcut } from '@/lib/shortcuts'
import {
  useApiConfigStore,
  useCatalogStore,
  useInstanceStore,
  useSettingsStore,
  useUIStore,
  useUpdateStore,
  useViewStore,
  initDesktopRoot,
  maybeOfferRootChoice,
  syncPhlRootWithBackend,
  bindHistorySync,
} from '@/stores'
import { DialogHost, Toaster } from '@/components/ui'
import { EnvironmentCompareDialog } from '@/features/environment/EnvironmentCompareDialog'
import { TrialDialog } from '@/features/trial/TrialDialog'
import { TitleBar } from '@/components/layout/TitleBar'
import { Router } from '@/components/layout/Router'
import { QuickSwitcher } from '@/components/layout/QuickSwitcher'
import { GuideOverlay } from '@/components/layout/GuideOverlay'
import { SetupDialog } from '@/features/setup/SetupDialog'
import { setupIsBusy, useSetupStore } from '@/features/setup/setupStore'

export default function App() {
  const loadInstances = useInstanceStore((s) => s.load)
  const loadCatalog = useCatalogStore((s) => s.load)
  const loadApiConfig = useApiConfigStore((s) => s.load)
  const navigate = useUIStore((s) => s.navigate)
  const back = useUIStore((s) => s.back)
  const setPaletteOpen = useUIStore((s) => s.setPaletteOpen)
  const paletteOpen = useUIStore((s) => s.paletteOpen)
  const dialogOpen = useUIStore((s) => s.dialog !== null)
  const overlayDepth = useUIStore((s) => s.overlayDepth)
  const syncSystemTheme = useUIStore((s) => s.syncSystemTheme)
  const motionLevel = useUIStore((s) => s.motion)
  const setupOpen = useSetupStore((s) => s.open)
  const instancesLoaded = useInstanceStore((s) => s.loaded)
  const catalogLoaded = useCatalogStore((s) => s.loaded)
  const [startupReady, setStartupReady] = useState(false)
  const firstRunOffered = useRef(false)

  useEffect(() => {
    // The real data root must be known before the catalog queries the
    // filesystem for installed versions. Both loaders can now genuinely fail
    // (they reach the disk), so the chain needs a handler — an unhandled
    // rejection here left the pages on their skeletons with no explanation.
    // The backend handshake runs first: its answer (the pointer file, or the
    // root this install already had) is what every instance command is
    // resolved against once the stores start reading the disk.
    const load = () => void syncPhlRootWithBackend()
      .then(() => initDesktopRoot())
      .then(() => Promise.all([loadCatalog(), loadInstances(), loadApiConfig()]))
      .then(() => useInstanceStore.getState().adoptPreviousSession())
      .then(async () => {
        // An interrupted root migration is the one state a restart must not
        // silently ignore: half the data lives in a different directory
        // until the user chooses 继续 or 撤销 (O-06). A *committed* journal
        // whose pointer switch never landed is the other recovery shape —
        // the data is complete at the new root, one click adopts it.
        const journal = await migrationStatus()
        if (!journal) {
          setStartupReady(true)
          return
        }
        const ui = useUIStore.getState()
        ui.toast({
          kind: 'warn',
          title: journal.committed
            ? '检测到待确认的数据目录迁移'
            : '检测到未完成的数据目录迁移',
          message: journal.committed
            ? '数据已全部到达新目录。前往「设置 → 存储」确认目录并清理迁移记录。'
            : '部分数据仍在新目录中。前往「设置 → 存储」可从中断处继续，或将已复制的数据原路退回。',
          duration: 10_000,
          action: {
            label: '去处理',
            run: () => {
              useViewStore.getState().setSettingsSection('storage')
              useUIStore.getState().navigate({ name: 'settings' })
            },
          },
        })
      })
      .catch((err) => {
        console.error('[phl] startup load failed:', err)
        useUIStore.getState().toast({
          kind: 'error',
          title: '加载失败',
          message: parseThrownError(err).message,
          action: {
            label: '重试',
            run: load,
          },
        })
      })
    load()
  }, [loadCatalog, loadInstances, loadApiConfig])

  // Update check: one signed manifest read, a few seconds after the window is
  // up so it never competes with the startup load. It is silent — a failure
  // here must not interrupt someone who is working — and it only toasts when a
  // newer version exists. Downloading and installing stay a deliberate click in
  // 设置 → 关于.
  const autoUpdateCheck = useSettingsStore((s) => s.autoUpdateCheck)
  useEffect(() => {
    if (!autoUpdateCheck) return
    const timer = window.setTimeout(
      () => void useUpdateStore.getState().check({ silent: true }),
      8000,
    )
    return () => window.clearTimeout(timer)
  }, [autoUpdateCheck])

  // Version catalog auto-sync. Deliberately cheap: one coarse timer that only
  // compares clocks on each tick, and no-ops while the window is hidden — so
  // a tray-minimized PHL does zero background work. The interval is user-
  // configurable (0 = off) precisely because of the overhead concern.
  const versionRefreshMinutes = useSettingsStore((s) => s.versionRefreshMinutes)
  useEffect(() => {
    if (!versionRefreshMinutes) return
    const id = setInterval(() => {
      if (document.hidden) return
      const cat = useCatalogStore.getState()
      if (Date.now() - cat.versionsSyncAttemptedAt >= versionRefreshMinutes * 60_000) {
        void cat.refreshVersions({ silent: true })
      }
    }, 15_000)
    return () => clearInterval(id)
  }, [versionRefreshMinutes])

  // The Tauri window starts hidden so the user never sees an unpainted frame.
  // Reveal it after the first paint, once the theme class is already applied.
  useEffect(() => {
    const raf = requestAnimationFrame(() => void desktop.ready())
    return () => cancelAnimationFrame(raf)
  }, [])

  // The task centre reads the backend registry (O-10); the poll loop is
  // adaptive and hidden-window-safe internally.
  useEffect(() => {
    startTaskPolling()
  }, [])

  // History traversal that the app does not initiate itself — native
  // Alt+←/→ and mouse side buttons, which WebView2 handles out of the box —
  // arrives as popstate. This bind keeps the in-app mirror stacks in step
  // with the address bar.
  useEffect(() => bindHistorySync(), [])

  // Closing the window is the app's decision, not the OS's: Rust hands the
  // request back so we can warn about instances that are still running.
  useEffect(() => {
    let unlisten: (() => void) | undefined
    let disposed = false

    void desktop
      .onCloseRequested(async () => {
        const ui = useUIStore.getState()
        if (setupIsBusy(useSetupStore.getState().status)) {
          ui.toast({ kind: 'info', title: '请先取消一键装好，等待当前操作结束后再退出' })
          return
        }
        const instances = useInstanceStore.getState()
        const stopOnExit = useSettingsStore.getState().closeStopsInstances
        if (stopOnExit && Object.values(instances.states).some((s) => s.status === 'starting' || s.status === 'stopping')) {
          ui.toast({ kind: 'info', title: '请先取消启动或等待启动、停止完成后再退出' })
          return
        }
        const running = instances.instances.filter(
          (i) => instances.states[i.id]?.status === 'running',
        )

        const ok = await ui.confirm({
          title: '退出 PHL',
          message: !running.length
            ? '确定要退出 PHL 吗？'
            : stopOnExit
              ? `有 ${running.length} 个实例正在运行，退出会一并停止它们的 DSH 进程。`
              : `有 ${running.length} 个实例正在运行。按当前设置，退出后它们的进程会被保留。`,
          detail: running.length
            ? running.map((i) => `${i.name}  :${instances.states[i.id]?.activePort ?? i.port}`).join('\n')
            : undefined,
          confirmLabel: '退出',
          tone: running.length && stopOnExit ? 'danger' : 'default',
        })

        if (!ok) return

        // The dialog above promises this; without it the setting was inert and
        // exiting left orphaned node.exe processes holding their ports, so the
        // next launch of the same instance failed to bind.
        if (stopOnExit && running.length) {
          const stopped = await Promise.all(running.map((i) => instances.stop(i.id)))
          if (stopped.some((ok) => !ok)) return
        }
        await instances.flushWrites()
        await desktop.exit()
      })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  // A desktop app should not offer the browser's page context menu. Text
  // selection stays available inside fields and monospace values.
  useEffect(() => {
    if (!desktop.isDesktop) return
    const onContextMenu = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null
      const selectable =
        el?.closest('input, textarea, [contenteditable], code, pre, .font-mono') !== null
      if (!selectable) e.preventDefault()
    }
    document.addEventListener('contextmenu', onContextMenu)
    return () => document.removeEventListener('contextmenu', onContextMenu)
  }, [])

  // Follow the OS while the theme is set to "system".
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => syncSystemTheme()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [syncSystemTheme])

  // Choose the root before the first-run flow starts downloading or creating.
  // Existing installs keep their guide and data. Empty installs get setup.
  useEffect(() => {
    if (!startupReady || !instancesLoaded || !catalogLoaded || firstRunOffered.current) return
    firstRunOffered.current = true
    if (useSetupStore.getState().open) return
    void maybeOfferRootChoice().then(() => {
      if (useSettingsStore.getState().guideSeen) return
      if (useInstanceStore.getState().instances.length === 0) useSetupStore.getState().show()
      else useUIStore.getState().setGuideOpen(true)
    }).catch((err) => {
      useUIStore.getState().toast({ kind: 'error', title: '首次运行引导失败', message: parseThrownError(err).message })
    })
  }, [startupReady, instancesLoaded, catalogLoaded])

  // The global bindings live in the shared shortcut catalogue
  // (`lib/shortcuts.ts`), which also drives the settings reference — so the
  // list on screen and what actually fires can never drift apart.
  useGlobalShortcut(shortcutById('palette'), () => setPaletteOpen(!paletteOpen), !setupOpen)
  useGlobalShortcut(
    shortcutById('go-back'),
    () => {
      // Esc is a "get me out" gesture: walk the drill path when there is
      // one, otherwise step up from a detail/wizard to its section.
      if (useUIStore.getState().navBack.length > 0) back()
      else useUIStore.getState().up()
    },
    // A dialog, the palette, or any overlay surface (dropdown, trial
    // wizard, env-compare) owns Escape while it is open: each closes on its
    // own listener, and without this gate the same keypress also navigated
    // the page behind the overlay.
    !paletteOpen && !dialogOpen && overlayDepth === 0,
  )
  useGlobalShortcut(shortcutById('settings'), () => navigate({ name: 'settings' }), !setupOpen)

  return (
    <MotionConfig reducedMotion={motionLevel === 'off' ? 'always' : 'never'}>
      <div className="flex h-full flex-col overflow-hidden bg-canvas text-ink">
        <TitleBar />
        <Router />
      </div>
      <Toaster />
      <SetupDialog />
      <DialogHost />
      <EnvironmentCompareDialog />
      <TrialDialog />
      <QuickSwitcher />
      <GuideOverlay />
    </MotionConfig>
  )
}
