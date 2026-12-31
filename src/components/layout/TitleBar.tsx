import { tr } from '@/i18n'
import { LanguageSwitch } from '@/components/ui/LanguageSwitch'
import { useId } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import {
  ArrowLeft,
  ArrowRight,
  Blocks,
  Boxes,
  CircleHelp,
  Copy,
  KeyRound,
  Minimize2,
  Minus,
  Moon,
  Package,
  Search,
  Settings,
  Square,
  Sun,
  X,
} from 'lucide-react'
import { cn } from '@/lib/cn'
import { desktop, isMac } from '@/lib/desktop'
import { useFullscreen } from '@/lib/useFullscreen'
import { useMaximized } from '@/lib/useMaximized'
import { CHROME_Z, D, useMotion } from '@/lib/motion'
import {
  routeTab,
  useInstanceStore,
  useUIStore,
  type Tab,
} from '@/stores'
import { IconButton, Kbd, Tooltip } from '@/components/ui'
import { Logo } from './Logo'
import { TaskCenter } from '@/features/tasks/TaskCenter'

const TABS: { id: Tab; label: string; icon: typeof Boxes }[] = [
  { id: 'instances', get label() { return tr('实例') }, icon: Boxes },
  { id: 'versions', get label() { return tr('环境') }, icon: Package },
  { id: 'plugins', get label() { return tr('插件') }, icon: Blocks },
  { id: 'apiConfig', get label() { return tr('模型') }, icon: KeyRound },
  { id: 'settings', get label() { return tr('设置') }, icon: Settings },
]

export function TitleBar() {
  const route = useUIStore((s) => s.route)
  const navigate = useUIStore((s) => s.navigate)
  const back = useUIStore((s) => s.back)
  const forward = useUIStore((s) => s.forward)
  const canGoBack = useUIStore((s) => s.navBack.length > 0)
  const canGoForward = useUIStore((s) => s.navForward.length > 0)
  const theme = useUIStore((s) => s.theme)
  const setTheme = useUIStore((s) => s.setTheme)
  const isDark = useUIStore((s) => s.isDark)
  const setPaletteOpen = useUIStore((s) => s.setPaletteOpen)
  const setGuideOpen = useUIStore((s) => s.setGuideOpen)
  const toast = useUIStore((s) => s.toast)
  const runningCount = useInstanceStore((s) =>
    s.instances.filter((i) => s.states[i.id]?.status === 'running').length,
  )
  const { t, spring } = useMotion()
  const indicatorId = useId()
  const maximized = useMaximized()
  const fullscreen = useFullscreen()

  const activeTab = routeTab(route)

  // In the browser these controls have nothing to act on; say so plainly
  // rather than leaving a dead button.
  const unavailable = () =>
    toast({
      kind: 'info',
      title: tr('窗口控制仅在桌面端可用'),
      message: tr('用 npm run app:dev 启动 Tauri 窗口。'),
      duration: 2800,
    })

  return (
    // At high zoom, collapse labels based on the actual space left for navigation.
    <header
      data-tauri-drag-region
      className={cn('relative flex shrink-0 select-none items-center gap-1 border-b border-line bg-chrome/90 px-2 backdrop-blur-xl', CHROME_Z)}
      style={{ height: 'var(--titlebar-h)', container: 'titlebar / inline-size' }}
    >
      {/* macOS (and browser-preview-of-macOS): the native traffic lights sit
          over this corner — the Rust shell switches the main window to
          Titled + Overlay titleBarStyle so they exist — and the web content
          extends under them. The native x inset is 12 logical points; leave
          a dedicated 76px slot before the logo. Native vertical positioning
          belongs to tauri.macos.conf.json (tao's y is not a top margin). */}
      <div
        data-tauri-drag-region
        className={cn(
          'flex shrink-0 items-center gap-1.5 pr-1.5',
          isMac ? 'pl-[76px]' : 'pl-1',
        )}
      >
        <Logo size={16} />
        <span data-titlebar-extra className="select-none text-sm font-semibold tracking-tight text-ink">PHL</span>
        {/* Browser/mock mode looks identical to a real run (install progress,
            link-plugins, "running"), so the only honest signal is a persistent
            badge here — it's visible on every page, including the plugin detail
            overlay and the launch dock, not just on the pages that disable. */}
        {!desktop.isDesktop && (
          <Tooltip
            side="bottom"
            content={
              <span className="flex flex-col gap-1">
                <span>{tr('浏览器模式（')}<Kbd>npm run dev</Kbd>{tr('）：演示数据，不写盘、不拉起真实进程。')}</span>
                <span>{tr('安装/卸载插件、启动实例只会播放动画。桌面版请用')} <Kbd>npm run app:dev</Kbd>{tr('。')}</span>
              </span>
            }
          >
            <span className="rounded-xs bg-warn/[0.12] px-1.5 py-0.5 text-2xs font-semibold text-warn ring-1 ring-inset ring-warn/25">
              {tr('浏览器模拟模式')}
            </span>
          </Tooltip>
        )}
      </div>

      {/* Back/forward sit between identity and navigation: they belong to the
          page history, not to the app. Fixed placeholders — greyed when there
          is nowhere to go — so the chevrons never jump and the hit target is
          always in the same spot. */}
      <div className="flex shrink-0 items-center">
        <Tooltip content={<span className="flex items-center gap-1">{tr('返回')} <Kbd>Alt</Kbd><Kbd>←</Kbd></span>} side="bottom">
          <IconButton label={tr('返回')} size="sm" variant="ghost" disabled={!canGoBack} onClick={back}>
            <ArrowLeft size={14} />
          </IconButton>
        </Tooltip>
        <Tooltip content={<span className="flex items-center gap-1">{tr('前进')} <Kbd>Alt</Kbd><Kbd>→</Kbd></span>} side="bottom">
          <IconButton label={tr('前进')} size="sm" variant="ghost" disabled={!canGoForward} onClick={forward}>
            <ArrowRight size={14} />
          </IconButton>
        </Tooltip>
      </div>

      <nav data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-0.5" style={{ containerType: 'inline-size' }}>
        {TABS.map((tab) => {
          const active = tab.id === activeTab
          const Icon = tab.icon
          return (
            <button
              key={tab.id}
              aria-label={tab.label}
              aria-current={active ? 'page' : undefined}
              title={tab.label}
              onClick={() => navigate({ name: tab.id } as never)}
              className={cn(
                'relative flex h-[26px] shrink-0 items-center gap-1.5 rounded-sm px-2 text-sm font-medium transition-colors duration-150',
                active ? 'text-ink' : 'text-ink-faint hover:text-ink-muted',
              )}
            >
              {active && (
                <motion.span
                  layoutId={indicatorId}
                  transition={spring}
                  className="absolute inset-0 rounded-sm bg-surface-hover"
                />
              )}
              <span className="relative z-10 flex items-center gap-1.5">
                <Icon size={13} strokeWidth={active ? 2.2 : 1.9} />
                {/* Icon-only when the row is too narrow: the label is a nicety,
                    the window controls are not. */}
                <span data-titlebar-label>{tab.label}</span>
              </span>
              {tab.id === 'instances' && runningCount > 0 && (
                <span className="relative z-10 ml-0.5 flex h-[15px] min-w-[15px] items-center justify-center rounded-full bg-ok/15 px-1 text-2xs font-semibold text-ok">
                  {runningCount}
                </span>
              )}
            </button>
          )
        })}
      </nav>

      <div data-tauri-drag-region className="ml-auto flex shrink-0 items-center gap-1 pr-1">
        <TaskCenter />

        <LanguageSwitch compact />

        <Tooltip
          content={<span className="flex items-center gap-1">{tr('快速跳转')} <Kbd>{isMac ? '⌘' : 'Ctrl'}</Kbd><Kbd>K</Kbd></span>}
          side="bottom"
        >
          <IconButton
            label={tr('快速跳转')}
            size="sm"
            variant="ghost"
            onClick={() => setPaletteOpen(true)}
          >
            <Search size={14} />
          </IconButton>
        </Tooltip>

        <Tooltip content={tr('入门指引')} side="bottom">
          <IconButton
            label={tr('入门指引')}
            size="sm"
            variant="ghost"
            onClick={() => setGuideOpen(true)}
          >
            <CircleHelp size={13} />
          </IconButton>
        </Tooltip>

        <Tooltip content={isDark ? tr('切换到浅色') : tr('切换到深色')} side="bottom">
          <IconButton
            label={tr('切换主题')}
            size="sm"
            variant="ghost"
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          >
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={isDark ? 'moon' : 'sun'}
                initial={{ opacity: 0, rotate: -60, scale: 0.7 }}
                animate={{ opacity: 1, rotate: 0, scale: 1 }}
                exit={{ opacity: 0, rotate: 60, scale: 0.7 }}
                transition={t(D.base)}
                className="flex"
              >
                {isDark ? <Moon size={14} /> : <Sun size={14} />}
              </motion.span>
            </AnimatePresence>
          </IconButton>
        </Tooltip>

        {/* State-driven escape hatch for fullscreen: on macOS the native
            lights disappear in fullscreen and the Overlay titlebar does not
            bring them back on hover, so without this the only exits are the
            keyboard shortcut and force-quitting. Same button on every
            desktop platform whenever the window reports fullscreen. */}
        {desktop.isDesktop && fullscreen && (
          <Tooltip
            content={
              <span className="flex items-center gap-1">
                {tr('退出全屏')} {isMac ? <><Kbd>⌃</Kbd><Kbd>⌘</Kbd><Kbd>F</Kbd></> : <><Kbd>Ctrl</Kbd><Kbd>Alt</Kbd><Kbd>F</Kbd></>}
              </span>
            }
            side="bottom"
          >
            <IconButton
              label={tr('退出全屏')}
              size="sm"
              variant="ghost"
              onClick={() =>
                void desktop.exitFullscreen().catch(() =>
                  toast({
                    kind: 'error',
                    title: tr('退出全屏失败'),
                    // The chord differs per platform, and Windows has no green
                    // button to fall back on.
                    message: isMac
                      ? tr('窗口未能退出全屏，请用 ⌃⌘F 或绿钮重试。')
                      : tr('窗口未能退出全屏，请用 Ctrl+Alt+F 重试。'),
                    duration: 4000,
                  }),
                )
              }
            >
              <Minimize2 size={14} />
            </IconButton>
          </Tooltip>
        )}

        {/* macOS draws the traffic lights itself (native titlebar); its own
            close also routes through `phl://close-requested` in Rust, so the
            custom controls are Windows/Linux/browser only. */}
        {!isMac && (
          <div className="ml-1 flex shrink-0 items-center self-stretch">
            <button
              aria-label={tr('最小化')}
              onClick={() => (desktop.isDesktop ? void desktop.minimize() : unavailable())}
              className="flex h-full w-10 items-center justify-center text-ink-faint transition-colors hover:bg-surface-hover hover:text-ink"
            >
              <Minus size={13} />
            </button>
            <button
              aria-label={maximized ? tr('向下还原') : tr('最大化')}
              onClick={() => (desktop.isDesktop ? void desktop.toggleMaximize() : unavailable())}
              className="flex h-full w-10 items-center justify-center text-ink-faint transition-colors hover:bg-surface-hover hover:text-ink"
            >
              {/* Two offset squares read as "restore" the way the OS draws it. */}
              {maximized ? <Copy size={11} className="-scale-x-100" /> : <Square size={10.5} />}
            </button>
            <button
              aria-label={tr('关闭')}
              onClick={() => (desktop.isDesktop ? void desktop.requestClose() : unavailable())}
              className="flex h-full w-10 items-center justify-center text-ink-faint transition-colors hover:bg-danger hover:text-danger-on"
            >
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    </header>
  )
}
