import { reportText } from '@/i18n/reports'
import { tr, useLanguage } from '@/i18n'
import { nodeRequirement } from '@/lib/nodeCompatibility'
import { Fragment, memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import {
  Archive,
  Check,
  ClipboardCopy,
  Download,
  ExternalLink,
  HardDrive,
  Package,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import { cn } from '@/lib/cn'
import { buildAgentInstallTask, releaseUrl } from '@/lib/githubBuildTask'
import { registryBase } from '@/services/tauriVersions'
import { useSettingsStore } from '@/stores/settingsStore'
import { openExternal } from '@/lib/desktop'
import { formatBytes, formatDate, formatSpeed } from '@/lib/format'
import { useMotion } from '@/lib/motion'
import {
  useCatalogStore,
  useInstanceStore,
  useUIStore,
  useViewStore,
  type VersionFilter,
} from '@/stores'
import type { VersionTransferProgress } from '@/stores/catalogTypes'
import type { DshVersion } from '@/types'
import { isVersionBusy } from '@/types/version'
import {
  Badge,
  Button,
  EmptyState,
  Input,
  Notice,
  ProgressBar,
  SectionCard,
  Skeleton,
  Tooltip,
} from '@/components/ui'
import { PageShell } from '@/components/layout/Page'
import { EnvironmentTabs, PanelDivider, PanelGroup, PanelItem, PanelShell, PanelStat } from '@/components/layout/Panel'

/* ------------------------------------------------------------------ *
 * panel
 * ------------------------------------------------------------------ */

export function VersionsPanel() {
  const versions = useCatalogStore((s) => s.versions)
  const filter = useViewStore((s) => s.versionFilter)
  const setFilter = useViewStore((s) => s.setVersionFilter)
  const query = useViewStore((s) => s.versionQuery)
  const setQuery = useViewStore((s) => s.setVersionQuery)

  const installed = versions.filter((v) => v.state.kind === 'installed')
  const counts: Record<VersionFilter, number> = {
    all: versions.length,
    installed: installed.length,
    available: versions.filter((v) => v.state.kind !== 'installed').length,
    legacy: versions.filter((v) => v.legacy).length,
  }

  const items: { id: VersionFilter; label: string; icon: ReactNode }[] = [
    { id: 'all', label: tr('全部版本'), icon: <Package size={14} /> },
    { id: 'installed', label: tr('已安装'), icon: <Check size={14} /> },
    { id: 'available', label: tr('可安装'), icon: <Download size={14} /> },
    { id: 'legacy', label: 'Legacy', icon: <Archive size={14} /> },
  ]

  return (
    <PanelShell>
      <EnvironmentTabs />
      <div className="p-2.5 pb-1">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={tr('搜索版本')}
          prefix={<Search size={13} />}
        />
      </div>

      <PanelGroup>
        {items.map((it) => (
          <PanelItem
            key={it.id}
            groupId="version-filter"
            icon={it.icon}
            label={it.label}
            count={counts[it.id]}
            active={filter === it.id}
            onClick={() => setFilter(it.id)}
          />
        ))}
      </PanelGroup>

      <PanelDivider />

      <PanelGroup title={tr('存储')}>
        <PanelStat label={tr('已安装')} value={tr('{0} 个', installed.length)} />
        <PanelStat
          label={tr('占用')}
          value={formatBytes(installed.reduce((sum, v) => sum + v.size, 0))}
        />
      </PanelGroup>

      <div className="mt-auto p-3">
        <div className="flex items-start gap-2 rounded-lg bg-surface-sunken p-3 text-sm leading-relaxed text-ink-faint ring-1 ring-inset ring-line">
          <HardDrive size={13} className="mt-[2px] shrink-0" />
          <span>{tr('多个版本可以同时安装。删除某个版本不会影响仍在使用它的实例配置，但这些实例将无法启动。')}</span>
        </div>
      </div>
    </PanelShell>
  )
}

/* ------------------------------------------------------------------ *
 * row
 * ------------------------------------------------------------------ */

/**
 * Inline escape hatch for a pending release: hand the "build this version
 * from source" job to a DSH agent. PHL generates the task and copies it; the
 * user pastes it into a running instance where the *agent's own* approval
 * gates apply to every command — PHL never runs the build silently. The
 * warning follows the AUR/Homebrew shape: consequence → responsibility →
 * safer alternative, and the safe path (wait for the registry) stays adjacent.
 */
function AgentBuildGuide({ versionName, onClose }: { versionName: string; onClose: () => void }) {
  const toast = useUIStore((s) => s.toast)
  const root = useSettingsStore((s) => s.root)
  const registry = registryBase()
  const task = buildAgentInstallTask({
    versionName,
    root,
    registryBase: registry.includes('npmjs.org') ? undefined : registry,
  })

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(task)
      toast({ kind: 'success', title: tr('安装任务已复制'), message: tr('粘贴到任一运行中的 DSH 对话框，逐步审批执行。'), duration: 6000 })
    } catch {
      toast({ kind: 'error', title: tr('复制失败'), message: tr('请手动选中下方文本复制。') })
    }
  }

  return (
    <div className="mt-3 rounded-lg bg-surface-sunken p-3.5 ring-1 ring-inset ring-line">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-base font-medium text-ink">{tr('让 DSH agent 从源码构建')} {versionName}</div>
          <p className="mt-1 text-sm leading-relaxed text-ink-muted">
            {tr('安装包源尚未收录此版本，但 GitHub 已发布源码。下面的任务会指导一个 DSH agent：克隆对应 tag → 安装依赖 → 构建 → 把产物放进 PHL 的 versions 目录并登记。')}
          </p>
        </div>
        <Button size="xs" variant="ghost" onClick={onClose} aria-label={tr('关闭')}>
          <X size={13} />
        </Button>
      </div>

      <div className="mt-2.5 rounded-md bg-warn/10 px-2.5 py-2 text-sm leading-relaxed text-ink-muted ring-1 ring-inset ring-warn/25">
        <span className="font-medium text-ink">{tr('注意：')}</span>
        {tr('源码构建耗时可能数分钟、可能失败，产物未经官方发布流程签名校验；agent 执行的每条命令需你自行审批，构建结果由你负责。此过程会调用模型、消耗 token。')}
        <span className="text-ink-faint"> {tr('推荐做法仍是等版本源收录后点「同步更新」自动安装。')}</span>
      </div>

      <details className="mt-2.5 group">
        <summary className="cursor-pointer list-none text-sm text-accent-ink hover:underline">
          {tr('查看安装任务全文')}
        </summary>
        <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-canvas p-2.5 font-mono text-xs leading-relaxed text-ink-muted ring-1 ring-inset ring-line">
          {task}
        </pre>
      </details>

      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="primary" onClick={() => void copy()}>
          <ClipboardCopy size={12} />
          {tr('复制安装任务')}
        </Button>
        <Button size="sm" variant="secondary" onClick={() => void openExternal(releaseUrl(versionName))}>
          <ExternalLink size={12} />
          {tr('在 GitHub 打开')}
        </Button>
      </div>
      <p className="mt-2 text-sm leading-relaxed text-ink-faint">
        {tr('用法：启动任一已安装版本的实例并打开 WebUI → 把任务粘贴给 agent → 逐步审批执行 → 完成后点本页右上角「同步更新」，PHL 会把构建出的版本登记为已安装。')}
      </p>
    </div>
  )
}

function formatElapsedSec(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return tr('{0} 秒', s)
  return tr('{0} 分 {1} 秒', Math.floor(s / 60), s % 60)
}

function VersionTransferFeedback({
  versionId,
  size,
  state,
}: {
  versionId: string
  size: number
  state: DshVersion['state']
}) {
  const transfer = useCatalogStore(
    (s): VersionTransferProgress | undefined => s.versionTransfers[versionId],
  )
  const kind: DshVersion['state']['kind'] = transfer?.stage ?? state.kind
  const progress =
    transfer?.progress ?? ('progress' in state ? state.progress : 0.97)
  const bytesDone =
    transfer?.bytesDone ?? (state.kind === 'downloading' ? state.bytesDone : 0)
  const bytesPerSec =
    transfer?.bytesPerSec ?? (state.kind === 'downloading' ? state.bytesPerSec : 0)
  const depsStartedAt = transfer?.startedAt ?? 0

  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (kind !== 'installing-deps') return
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [kind])

  const elapsedLabel =
    kind === 'installing-deps' && depsStartedAt > 0
      ? tr('已用 {0}', formatElapsedSec(now - depsStartedAt))
      : ''

  return (
    <div className="pt-3">
      <ProgressBar
        value={progress}
        indeterminate={
          kind === 'queued' || kind === 'installing-deps' || kind === 'removing'
        }
        active={kind === 'downloading'}
        height={4}
      />
      <div className="mt-1.5 flex items-center justify-between gap-2 text-sm text-ink-faint">
        <span className="min-w-0 truncate">
          {kind === 'queued'
            ? tr('排队中…')
            : kind === 'downloading'
              ? `${formatBytes(bytesDone)} / ${formatBytes(size)}`
              : kind === 'extracting'
                ? tr('正在解压到版本目录…')
                : kind === 'installing-deps'
                  ? (transfer?.detail ? reportText(transfer.detail) : tr('正在安装依赖（npm），冷安装可能需要几分钟…'))
                  : kind === 'removing'
                    ? tr('正在删除版本目录…')
                    : tr('正在校验完整性…')}
        </span>
        <span className="num shrink-0">
          {kind === 'downloading'
            ? formatSpeed(bytesPerSec)
            : kind === 'installing-deps'
              ? elapsedLabel
              : kind === 'removing' || kind === 'verifying' || kind === 'queued'
                ? ''
                : `${Math.round(progress * 100)}%`}
        </span>
      </div>
    </div>
  )
}

const VersionRow = memo(function VersionRow({
  version,
  usedBy,
}: {
  version: DshVersion
  usedBy: string[]
}) {
  useLanguage()
  const install = useCatalogStore((s) => s.installVersion)
  const cancel = useCatalogStore((s) => s.cancelVersion)
  const remove = useCatalogStore((s) => s.removeVersion)
  const confirm = useUIStore((s) => s.confirm)
  const { t, riseItem } = useMotion()
  const [guideOpen, setGuideOpen] = useState(false)

  const state = version.state
  const installed = state.kind === 'installed'
  const busy = isVersionBusy(version)

  const onRemove = async () => {
    const ok = await confirm({
      title: tr('删除 DSH {0}', version.name),
      message: usedBy.length
        ? tr('有 {0} 个实例固定使用这个版本，删除后它们将无法启动，直到重新安装。', usedBy.length)
        : tr('版本包会从本机移除，实例数据不受影响。'),
      detail: usedBy.join(tr('、')) || undefined,
      tone: usedBy.length ? 'danger' : 'default',
      confirmLabel: tr('删除'),
    })
    if (ok) await remove(version.id)
  }

  return (
    <motion.li variants={riseItem}>
      <div
        className={cn(
          'group/row relative overflow-hidden rounded-lg bg-surface px-3.5 py-3 ring-1 ring-inset transition-[box-shadow,background-color] duration-200',
          state.kind === 'failed' ? 'ring-danger/25' : 'ring-line hover:ring-line-strong/70',
        )}
      >
        <div className="flex items-center gap-3">
          <span
            className={cn(
              'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
              installed ? 'bg-ok/10 text-ok' : 'bg-surface-sunken text-ink-faint',
            )}
          >
            <Package size={16} />
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-md font-medium text-ink">{version.name}</span>
              {version.latest && (
                <Tooltip
                  content={
                    version.pendingPublish
                      ? tr('上游最新发布的版本；安装包尚未上架 npm，暂时只能让 agent 从源码构建')
                      : tr('发布源中版本号最高的一版')
                  }
                >
                  <Badge tone="accent">{tr('最新')}</Badge>
                </Tooltip>
              )}
              {version.channel === 'nightly' && <Badge tone="warn">Nightly</Badge>}
              {version.channel === 'alpha' && <Badge tone="warn">Alpha</Badge>}
              {version.legacy && <Badge tone="neutral">Legacy</Badge>}
              {installed && state.installHealth === 'degraded' && (
                <Tooltip
                  content={tr('部分依赖在安装时被跳过：{0}', (state.skippedDependencies ?? []).join(tr('、')))}
                >
                  <Badge tone="warn">{tr('依赖降级')}</Badge>
                </Tooltip>
              )}
              {installed && <Badge tone="ok">{tr('已安装')}</Badge>}
              {version.pendingPublish && (
                <Tooltip
                  content={tr('GitHub 已发布此版本，但 npm 尚未上架安装包；上架后会自动提醒并可安装，也可让 agent 从源码构建')}
                >
                  <Badge tone="warn">{tr('npm 未收录')}</Badge>
                </Tooltip>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-faint">
              {[
                version.releasedAt ? <span key="date">{formatDate(version.releasedAt)}</span> : null,
                version.size > 0 ? <span key="size">{formatBytes(version.size)}</span> : null,
                <span key="node">Node {nodeRequirement(version)}</span>,
              ]
                .filter(Boolean)
                .map((item, i) => (
                  <Fragment key={`meta-${i}`}>
                    {i > 0 && <span className="text-ink-faint/50">·</span>}
                    {item}
                  </Fragment>
                ))}
              {usedBy.length > 0 && (
                <>
                  <span className="text-ink-faint/50">·</span>
                  <Tooltip content={usedBy.join(tr('、'))}>
                    <span className="text-accent-ink">{tr('{0} 个实例使用', usedBy.length)}</span>
                  </Tooltip>
                </>
              )}
              {version.pendingPublish && (
                <>
                  <span className="text-ink-faint/50">·</span>
                  <button
                    className="text-accent-ink transition-colors hover:underline"
                    onClick={() => void openExternal(releaseUrl(version.name))}
                  >
                    {tr('在 GitHub 查看')}
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {busy ? (
              <Button size="sm" variant="secondary" onClick={() => cancel(version.id)}>
                <X size={12} />
                {tr('取消')}
              </Button>
            ) : installed ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={onRemove}
                className="opacity-0 transition-opacity group-hover/row:opacity-100 focus:opacity-100"
              >
                <Trash2 size={12} />
                {tr('删除')}
              </Button>
            ) : version.pendingPublish ? (
              <Button size="sm" variant="secondary" onClick={() => setGuideOpen((v) => !v)}>
                <Package size={12} />
                {tr('让 agent 构建')}
              </Button>
            ) : state.kind === 'failed' ? (
              <Button size="sm" variant="secondary" onClick={() => void install(version.id)}>
                <RotateCcw size={12} />
                {tr('重试')}
              </Button>
            ) : (
              <Button size="sm" variant="primary" onClick={() => void install(version.id)}>
                <Download size={12} />
                {tr('安装')}
              </Button>
            )}
          </div>
        </div>

        {/* download / extract feedback */}
        <AnimatePresence initial={false}>
          {busy && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={t(0.24)}
              className="overflow-hidden"
            >
              <VersionTransferFeedback
                versionId={version.id}
                size={version.size}
                state={state}
              />
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence initial={false}>
          {version.pendingPublish && guideOpen && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={t(0.24)}
              className="overflow-hidden"
            >
              <AgentBuildGuide versionName={version.name} onClose={() => setGuideOpen(false)} />
            </motion.div>
          )}
        </AnimatePresence>

        {state.kind === 'failed' && (
          <div className="mt-2.5 text-sm text-danger">{state.reason}</div>
        )}

        {version.notes.length > 0 && (
          <div className="mt-2.5 border-t border-line pt-2.5">
            <ul className="space-y-0.5">
              {version.notes.map((note, i) => (
                <li key={i} className="flex gap-2 text-sm text-ink-muted">
                  <span className="text-ink-faint/60">·</span>
                  {note}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </motion.li>
  )
})

/* ------------------------------------------------------------------ *
 * page
 * ------------------------------------------------------------------ */

/** "14:32" — the sync label only cares about time of day. */
function formatClock(ms: number) {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const EMPTY_USED_BY: string[] = []

export function VersionsPage() {
  const versions = useCatalogStore((s) => s.versions)
  const loaded = useCatalogStore((s) => s.versionsLoaded)
  const syncing = useCatalogStore((s) => s.versionsSyncing)
  const syncedAt = useCatalogStore((s) => s.versionsSyncedAt)
  const refreshVersions = useCatalogStore((s) => s.refreshVersions)
  const instances = useInstanceStore((s) => s.instances)
  const filter = useViewStore((s) => s.versionFilter)
  const query = useViewStore((s) => s.versionQuery)
  const { stagger } = useMotion()
  const listVariants = useMemo(() => stagger(), [stagger])

  const usedBy = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const i of instances) {
      const list = map.get(i.versionId)
      if (list) list.push(i.name)
      else map.set(i.versionId, [i.name])
    }
    return map
  }, [instances])

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = versions.filter((v) => {
      if (filter === 'installed' && v.state.kind !== 'installed') return false
      if (filter === 'available' && v.state.kind === 'installed') return false
      if (filter === 'legacy' && !v.legacy) return false
      return !q || v.name.toLowerCase().includes(q)
    })
    return filtered
      .map((v) => ({ v, ts: v.releasedAt ? Date.parse(v.releasedAt) || 0 : 0 }))
      .sort((a, b) => b.ts - a.ts)
      .map((entry) => entry.v)
  }, [versions, filter, query])

  const orphaned = useMemo(() => {
    const installedIds = new Set<string>()
    for (const v of versions) {
      if (v.state.kind === 'installed') installedIds.add(v.id)
    }
    return instances.filter((i) => !installedIds.has(i.versionId))
  }, [instances, versions])

  return (
    <PageShell
      title={tr('DSH 版本')}
      subtitle={tr('多个版本可以同时安装在本机。实例固定引用其中一个，升级不会覆盖旧版本。')}
      actions={
        <>
          {syncedAt !== null && (
            <span className="mr-1 text-sm text-ink-faint">
              {syncing ? tr('同步中…') : tr('上次同步 {0}', formatClock(syncedAt))}
            </span>
          )}
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void refreshVersions()}
            disabled={syncing}
          >
            <RefreshCw size={12} className={cn(syncing && 'animate-spin')} />
            {syncing ? tr('同步中') : tr('同步更新')}
          </Button>
        </>
      }
    >
      {orphaned.length > 0 && (
        <Notice tone="warn" title={tr('有实例引用了未安装的版本')} className="mb-4">
          {orphaned.map((i) => i.name).join(tr('、'))} {tr('暂时无法启动。安装对应版本后即可恢复。')}
        </Notice>
      )}

      {!loaded ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-[92px]" />
          ))}
        </div>
      ) : visible.length === 0 ? (
        <EmptyState icon={<Package size={20} />} title={tr('没有匹配的版本')} description={tr('换一个筛选条件试试。')} />
      ) : (
        <motion.ul variants={listVariants} initial="hidden" animate="show" className="space-y-2">
          {visible.map((v) => (
            <VersionRow key={v.id} version={v} usedBy={usedBy.get(v.id) ?? EMPTY_USED_BY} />
          ))}
        </motion.ul>
      )}

      <SectionCard title={tr('关于版本隔离')} collapsible defaultOpen={false} className="mt-6">
        <div className="space-y-2 text-base leading-relaxed text-ink-muted">
          <p>
            {tr('每个版本安装在')} <code className="font-mono text-sm">versions/</code> {tr('下的独立目录，实例通过 id 引用它，而不是依赖全局安装。')}
          </p>
          <p>
            {tr('这意味着同一台机器上可以同时存在 rc.5 与 rc.8，并由不同实例分别使用；升级一个实例不会影响另一个。')}
          </p>
        </div>
      </SectionCard>
    </PageShell>
  )
}
