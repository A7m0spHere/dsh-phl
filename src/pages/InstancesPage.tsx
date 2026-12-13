import { parseThrownError } from '@/lib/errorCodes'
import { useMemo, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import {
  Boxes,
  Activity,
  ChevronDown,
  CirclePause,
  CirclePlay,
  FileUp,
  FlaskConical,
  FolderInput,
  LayoutGrid,
  Package,
  Plus,
  Rows3,
  Search,
  Star,
  X,
} from 'lucide-react'
import { formatBytes } from '@/lib/format'
import { useMotion } from '@/lib/motion'
import { chooseBundleFile } from '@/lib/desktop'
import { importBundleAsInstance, readBundle, type BundlePreview } from '@/services/bundles'
import {
  useCatalogStore,
  useInstanceStore,
  useUIStore,
  useViewStore,
  type InstanceFilter,
  type InstanceSort,
} from '@/stores'
import { Button, EmptyState, Input, Menu, Segmented, Skeleton } from '@/components/ui'
import { PageShell } from '@/components/layout/Page'
import { PanelDivider, PanelGroup, PanelItem, PanelShell, PanelStat } from '@/components/layout/Panel'
import { InstanceCard } from '@/components/instance/InstanceCard'
import { InstanceWelcome } from '@/components/instance/InstanceWelcome'
import { LaunchDock } from '@/components/instance/LaunchDock'
import { OfficialDesktopCard } from '@/components/instance/OfficialDesktopCard'
import { InstanceProcessPanel } from '@/features/processes/InstanceProcessPanel'
import { TrialUpgradeBanner } from '@/features/trial/TrialUpgradeBanner'
import { pickDefaultTrialInstance, pickTrialUpgradeCandidate } from '@/features/trial/trialNarrative'
import { useTrialWizardStore } from '@/features/trial/trialStore'

/* ------------------------------------------------------------------ *
 * context panel
 * ------------------------------------------------------------------ */

export function InstancesPanel() {
  const instances = useInstanceStore((s) => s.instances)
  const states = useInstanceStore((s) => s.states)
  const versions = useCatalogStore((s) => s.versions)
  const query = useViewStore((s) => s.instanceQuery)
  const setQuery = useViewStore((s) => s.setInstanceQuery)
  const filter = useViewStore((s) => s.instanceFilter)
  const setFilter = useViewStore((s) => s.setInstanceFilter)
  const sort = useViewStore((s) => s.instanceSort)
  const setSort = useViewStore((s) => s.setInstanceSort)

  const counts = useMemo(() => {
    const running = instances.filter((i) => states[i.id]?.status === 'running').length
    return {
      all: instances.length,
      running,
      stopped: instances.length - running,
      favorite: instances.filter((i) => i.favorite).length,
    }
  }, [instances, states])

  const disk = instances.reduce((sum, i) => sum + i.diskUsage, 0)
  const installedVersions = versions.filter((v) => v.state.kind === 'installed').length

  const filters: { id: InstanceFilter; label: string; icon: ReactNode; count: number }[] = [
    { id: 'all', label: '全部实例', icon: <Boxes size={14} />, count: counts.all },
    { id: 'running', label: '运行中', icon: <CirclePlay size={14} />, count: counts.running },
    { id: 'stopped', label: '已停止', icon: <CirclePause size={14} />, count: counts.stopped },
    { id: 'favorite', label: '已置顶', icon: <Star size={14} />, count: counts.favorite },
  ]

  return (
    <PanelShell>
      <div className="p-2.5 pb-1">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索实例"
          prefix={<Search size={13} />}
          suffix={
            query ? (
              <button onClick={() => setQuery('')} aria-label="清除" className="transition-colors hover:text-ink">
                <X size={12} />
              </button>
            ) : undefined
          }
        />
      </div>

      <PanelGroup>
        {filters.map((f) => (
          <PanelItem
            key={f.id}
            groupId="instance-filter"
            icon={f.icon}
            label={f.label}
            count={f.count}
            active={filter === f.id}
            onClick={() => setFilter(f.id)}
          />
        ))}
      </PanelGroup>

      <PanelDivider />

      <PanelGroup title="排序">
        <Segmented
          block
          size="sm"
          value={sort}
          onChange={(v) => setSort(v as InstanceSort)}
          options={[
            { value: 'recent', label: '最近' },
            { value: 'name', label: '名称' },
            { value: 'version', label: '版本' },
          ]}
        />
      </PanelGroup>

      <PanelDivider />

      <PanelGroup title="概览">
        <PanelStat label="实例" value={counts.all} />
        <PanelStat label="运行中" value={counts.running} tone={counts.running ? 'ok' : 'default'} />
        <PanelStat label="已安装版本" value={installedVersions} />
        <PanelStat label="占用空间" value={formatBytes(disk)} />
      </PanelGroup>

    </PanelShell>
  )
}

/* ------------------------------------------------------------------ *
 * page
 * ------------------------------------------------------------------ */

export function InstancesPage() {
  const instanceView = useViewStore((state) => state.instanceView)
  const setInstanceView = useViewStore((state) => state.setInstanceView)
  const instances = useInstanceStore((s) => s.instances)
  const states = useInstanceStore((s) => s.states)
  const loaded = useInstanceStore((s) => s.loaded)
  const focusId = useInstanceStore((s) => s.focusId)
  const versions = useCatalogStore((s) => s.versions)
  const query = useViewStore((s) => s.instanceQuery)
  const setQuery = useViewStore((s) => s.setInstanceQuery)
  const filter = useViewStore((s) => s.instanceFilter)
  const setFilter = useViewStore((s) => s.setInstanceFilter)
  const sort = useViewStore((s) => s.instanceSort)
  const layout = useUIStore((s) => s.layout)
  const setLayout = useUIStore((s) => s.setLayout)
  const showDock = useUIStore((s) => s.showLaunchDock)
  const push = useUIStore((s) => s.push)
  const confirm = useUIStore((s) => s.confirm)
  const suggestPort = useInstanceStore((s) => s.suggestPort)
  const admitInstance = useInstanceStore((s) => s.admitInstance)
  const { stagger } = useMotion()

  const importBundle = async () => {
    const ui = useUIStore.getState()
    const path = await chooseBundleFile()
    if (!path) return
    let preview: BundlePreview
    try {
      preview = await readBundle(path)
    } catch (err) {
      ui.toast({
        kind: 'error',
        title: '无法读取 Bundle',
        message: parseThrownError(err).message,
      })
      return
    }
    // 凭据值从不随 Bundle 携带:预览里列出导入后需要重新配置的变量,
    // 机器本地变量的值同样会在导入时丢弃。
    const notes: string[] = ['Bundle 携带配置与插件记录；插件文件请在导入后通过插件页重新安装。']
    if (preview.credentials.length > 0) {
      notes.push(`导入后需重新配置凭据：${preview.credentials.join('、')}。`)
    }
    if (preview.machineOnly.length > 0) {
      notes.push(`机器本地变量（${preview.machineOnly.join('、')}）的值不随 Bundle 携带。`)
    }
    const ok = await confirm({
      title: `导入「${preview.name}」`,
      // Resolve the `dsh-<ver>` id against the catalog so the dialog shows
      // the display name like every other version surface; the raw id is
      // only the fallback when the catalog does not know the version.
      message: `版本 ${versions.find((v) => v.id === preview.versionId)?.name ?? preview.versionId} · Runtime ${preview.runtimeId} · 端口 ${preview.port} · ${preview.pluginCount} 条插件记录。`,
      detail: notes.join(' '),
      confirmLabel: '导入',
    })
    if (!ok) return

    // Identity fields are the importer's (fresh id, free port); the manifest
    // conventions and the backend-record conversion belong to the bundle
    // service, not to this component.
    try {
      const { instance, credentials } = await importBundleAsInstance(path, preview, suggestPort())
      admitInstance(instance)
      const notes: string[] = []
      if (preview.pluginCount > 0) {
        notes.push(`包含 ${preview.pluginCount} 条插件记录，可在插件页重新安装。`)
      }
      if (credentials.length > 0) {
        notes.push(`需重新配置凭据：${credentials.join('、')}。`)
      }
      ui.toast({
        kind: 'success',
        title: `已导入「${instance.name}」`,
        message: notes.length > 0 ? notes.join(' ') : undefined,
      })
    } catch (err) {
      ui.toast({
        kind: 'error',
        title: '导入 Bundle 失败',
        message: parseThrownError(err).message,
      })
    }
  }

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    const versionName = (id: string) => versions.find((v) => v.id === id)?.name ?? id

    let list = instances.filter((i) => {
      if (filter === 'running' && states[i.id]?.status !== 'running') return false
      if (filter === 'stopped' && states[i.id]?.status === 'running') return false
      if (filter === 'favorite' && !i.favorite) return false
      if (!q) return true
      return (
        i.name.toLowerCase().includes(q) ||
        (i.note ?? '').toLowerCase().includes(q) ||
        versionName(i.versionId).toLowerCase().includes(q) ||
        String(i.port).includes(q)
      )
    })

    list = [...list].sort((a, b) => {
      // Running instances always float to the top: what is live is what the
      // user is most likely to act on next.
      const ra = states[a.id]?.status === 'running' ? 1 : 0
      const rb = states[b.id]?.status === 'running' ? 1 : 0
      if (ra !== rb) return rb - ra
      if (a.favorite !== b.favorite) return a.favorite ? -1 : 1
      switch (sort) {
        case 'name':
          return a.name.localeCompare(b.name)
        case 'version':
          return versionName(b.versionId).localeCompare(versionName(a.versionId))
        case 'created':
          return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        default:
          return new Date(b.lastRunAt ?? 0).getTime() - new Date(a.lastRunAt ?? 0).getTime()
      }
    })
    return list
  }, [instances, states, versions, query, filter, sort])

  const trialTarget = useMemo(() => {
    const candidate = pickTrialUpgradeCandidate(instances, versions, focusId)
    if (candidate) {
      return { instanceId: candidate.instance.id, targetVersion: candidate.targetVersion.name }
    }
    const fallback = pickDefaultTrialInstance(instances, focusId)
    return fallback ? { instanceId: fallback.id, targetVersion: null } : null
  }, [instances, versions, focusId])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <PageShell
          title="实例"
          subtitle="管理独立的 DSH 环境，让不同版本与配置并行工作。"
          // 卡片网格页：比默认数据宽度更宽，最大化窗口下 3–4 列方片才摆得开。
          maxWidth={1200}
          actions={
            <>
              <Menu
                align="start"
                trigger={({ toggle, menuProps }) => (
                  <Button variant="secondary" onClick={toggle} {...menuProps}>
                    导入 / 接入 <ChevronDown size={12} />
                  </Button>
                )}
                items={[
                  { id: 'adopt', label: '接入本机 DSH', icon: <FolderInput size={13} />, onSelect: () => push({ name: 'adopt' }) },
                  { id: 'pack', label: '安装整合包', icon: <Package size={13} />, onSelect: () => push({ name: 'installPack' }) },
                  {
                    id: 'bundle',
                    separated: true,
                    label: '导入 Bundle',
                    icon: <FileUp size={13} />,
                    onSelect: () => void importBundle(),
                  },
                ]}
              />
              {trialTarget && (
                <Button
                  variant="secondary"
                  onClick={() =>
                    useTrialWizardStore
                      .getState()
                      .open(trialTarget.instanceId, trialTarget.targetVersion)
                  }
                >
                  <FlaskConical size={13} />
                  试升级
                </Button>
              )}
              {instances.length > 0 && <Button variant="primary" onClick={() => push({ name: 'create' })}>
                <Plus size={13} />
                新建实例
              </Button>}
            </>
          }
          toolbar={instances.length > 0 ? (
            <>
              <span className="text-sm text-ink-faint">
                共 {visible.length} 个{(filter !== 'all' || query.trim()) && ' · 已筛选'}
              </span>
              <div className="ml-auto">
                <Segmented
                  size="sm"
                  value={instanceView === 'processes' ? 'processes' : layout}
                  onChange={(value) => {
                    setInstanceView(value === 'processes' ? 'processes' : 'instances')
                    if (value !== 'processes') setLayout(value as 'grid' | 'list')
                  }}
                  options={[
                    { value: 'grid', label: '', icon: <LayoutGrid size={12} />, hint: '卡片视图' },
                    { value: 'list', label: '', icon: <Rows3 size={12} />, hint: '列表视图' },
                    { value: 'processes', label: '进程', icon: <Activity size={12} />, hint: '进程总览' },
                  ]}
                />
              </div>
            </>
          ) : undefined}
        >
          <OfficialDesktopCard />
          {loaded && instances.length > 0 && instanceView !== 'processes' && <TrialUpgradeBanner />}
          {/* 列数由 .inst-grid 的容器查询决定（见 index.css）：内容区够宽
              才加列，125% DPI 小窗口也能排出真正的卡片。 */}
          <div className="inst-grid-scope">
            {!loaded ? (
              <div className="inst-grid">
                {[0, 1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-[104px]" />
                ))}
              </div>
            ) : instances.length === 0 ? (
              <InstanceWelcome />
            ) : instanceView === 'processes' ? (
              <InstanceProcessPanel instances={visible} />
            ) : visible.length === 0 ? (
              <EmptyState
                icon={<Boxes size={20} />}
                title="没有匹配的实例"
                description="试试其他关键词，或清除搜索与筛选条件。"
                action={
                  <Button variant="secondary" onClick={() => {
                    setQuery('')
                    setFilter('all')
                  }}>
                    显示全部实例
                  </Button>
                }
              />
            ) : (
              <motion.div
                variants={stagger()}
                initial="hidden"
                animate="show"
                className={layout === 'grid' ? 'inst-grid' : 'flex flex-col gap-1.5'}
              >
                {/* `sync`, not `popLayout`: popLayout lifts an exiting card out of
                    flow (position:absolute) while it animates out, and an
                    interrupted exit — e.g. tab-switching mid-animation — strands
                    that full-size ghost over the grid, swallowing every click on
                    the instances page. sync cross-fades in flow with no floating
                    node. */}
                <AnimatePresence mode="sync">
                  {visible.map((instance) => (
                    <InstanceCard key={instance.id} instance={instance} layout={layout} />
                  ))}
                </AnimatePresence>
              </motion.div>
            )}
          </div>
        </PageShell>
      </div>
      {showDock && loaded && <LaunchDock />}
    </div>
  )
}
