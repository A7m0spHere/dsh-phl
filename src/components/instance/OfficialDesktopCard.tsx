import { tr } from '@/i18n'
import { useEffect } from 'react'
import { AppWindow, ChevronDown, FolderOpen, Power, RefreshCw, Rocket } from 'lucide-react'
import { Badge, Button } from '@/components/ui'
import { revealPath } from '@/lib/desktop'
import {
  startOfficialDesktopPolling,
  stopOfficialDesktopPolling,
  useOfficialDesktopStore,
} from '@/stores/officialDesktopStore'

/**
 * The 「官方桌面端」 singleton card on the instances page: one install per
 * machine, owned by its own installer/updater. PHL only ever *reads* it and
 * drives launch/quit — the card says so on every state, and unknown status never enables launch.
 */

/** The running halo, matching the instance list's ambient "this one is live". */
function RunningDot() {
  return (
    <span className="relative inline-flex h-1.5 w-1.5 items-center justify-center">
      <span className="absolute inset-0 animate-halo rounded-full bg-ok" aria-hidden />
      <span className="relative h-1.5 w-1.5 rounded-full bg-ok" />
    </span>
  )
}

export function OfficialDesktopCard() {
  const info = useOfficialDesktopStore((s) => s.info)
  const loading = useOfficialDesktopStore((s) => s.loading)
  const launching = useOfficialDesktopStore((s) => s.launching)
  const quitting = useOfficialDesktopStore((s) => s.quitting)
  const error = useOfficialDesktopStore((s) => s.error)
  const refresh = useOfficialDesktopStore((s) => s.refresh)
  const launch = useOfficialDesktopStore((s) => s.launch)
  const requestQuit = useOfficialDesktopStore((s) => s.requestQuit)

  // Poll only while the card is on screen; the loop also stops itself once
  // there is nothing left to watch (not installed / unsupported).
  useEffect(() => {
    startOfficialDesktopPolling()
    return () => stopOfficialDesktopPolling()
  }, [])

  if (info?.status !== 'installed') return null
  const running = error ? undefined : info.running

  return (
    <details className="group mb-2.5 rounded-lg bg-surface px-3 py-2.5 ring-1 ring-inset ring-line">
      <summary className="flex min-h-[28px] cursor-pointer list-none flex-wrap items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm bg-surface-sunken text-ink-faint">
          <AppWindow size={13} />
        </span>
        <span className="text-md font-medium text-ink">{tr('官方桌面端')}</span>
        {info.version && <Badge tone="outline">v{info.version}</Badge>}
        {running === true ? (
          <Badge tone="ok"><RunningDot />{tr('运行中')}</Badge>
        ) : running === false ? (
          <Badge tone="neutral">{tr('未运行')}</Badge>
        ) : (
          <Badge tone="warn">{loading ? tr('正在检测') : tr('状态未知')}</Badge>
        )}
        <ChevronDown size={14} className="ml-auto text-ink-faint group-open:rotate-180" />
      </summary>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {running === false && (
          <Button variant="primary" size="sm" loading={launching} onClick={() => void launch()}>
            <Rocket size={13} />
            {tr('启动')}
          </Button>
        )}
        {running === true && (
          <Button variant="secondary" size="sm" loading={quitting} onClick={() => void requestQuit()}>
            <Power size={13} />
            {tr('请求退出')}
          </Button>
        )}
        {info.root && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              if (info.root) void revealPath(info.root)
            }}
          >
            <FolderOpen size={13} />
            {tr('打开安装目录')}
          </Button>
        )}
        <Button variant="secondary" size="sm" loading={loading} onClick={() => void refresh()}>
          <RefreshCw size={13} />
          {tr('重新检测')}
        </Button>
      </div>
      <p className="mt-1 truncate text-2xs text-ink-faint">
        {error ?? [info.root, tr('由官方安装与更新 · PHL 只读管理')].filter(Boolean).join(' · ')}
      </p>
    </details>
  )
}
