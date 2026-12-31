import { tr } from '@/i18n'
import { useSetupStore } from '@/features/setup/setupStore'
import { parseThrownError } from '@/lib/errorCodes'
import { useMemo, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import {
  ArrowLeft,
  Boxes,
  FileInput,
  Activity,
  ChevronDown,
  CirclePause,
  CirclePlay,
  FileUp,
  FolderInput,
  LayoutGrid,
  History,
  Package,
  Plus,
  Rows3,
  Search,
  Star,
  X,
} from 'lucide-react'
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
import { PanelDivider, PanelGroup, PanelItem, PanelShell } from '@/components/layout/Panel'
import { InstanceCard } from '@/components/instance/InstanceCard'
import { InstanceWelcome } from '@/components/instance/InstanceWelcome'
import { LaunchDock } from '@/components/instance/LaunchDock'
import { OfficialDesktopCard } from '@/components/instance/OfficialDesktopCard'
import { InstanceProcessPanel } from '@/features/processes/InstanceProcessPanel'

/* ------------------------------------------------------------------ *
 * context panel
 * ------------------------------------------------------------------ */

export function InstanceToolPanel() {
  const navigate = useUIStore((s) => s.navigate)
  const route = useUIStore((s) => s.route.name)
  return (
    <PanelShell>
      <PanelGroup>
        <PanelItem icon={<ArrowLeft size={14} />} label={tr('返回实例')} onClick={() => navigate({ name: 'instances' })} />
        {route === 'sessionBrowser'
          ? <PanelItem icon={<History size={14} />} label={tr('会话与用量')} active />
          : <PanelItem icon={<FileInput size={14} />} label={tr('导入模板')} active />}
      </PanelGroup>
    </PanelShell>
  )
}

export function InstancesPanel() {
  const instances = useInstanceStore((s) => s.instances)
  const states = useInstanceStore((s) => s.states)
  const query = useViewStore((s) => s.instanceQuery)
  const setQuery = useViewStore((s) => s.setInstanceQuery)
  const filter = useViewStore((s) => s.instanceFilter)
  const setFilter = useViewStore((s) => s.setInstanceFilter)
  const sort = useViewStore((s) => s.instanceSort)
  const setSort = useViewStore((s) => s.setInstanceSort)

  const push = useUIStore((s) => s.push)

  const counts = useMemo(() => {
    const running = instances.filter((i) => states[i.id]?.status === 'running').length
    return {
      all: instances.length,
      running,
      stopped: instances.length - running,
      favorite: instances.filter((i) => i.favorite).length,
    }
  }, [instances, states])


  const filters: { id: InstanceFilter; label: string; icon: ReactNode; count: number }[] = [
    { id: 'all', label: tr('全部实例'), icon: <Boxes size={14} />, count: counts.all },
    { id: 'running', label: tr('运行中'), icon: <CirclePlay size={14} />, count: counts.running },
    { id: 'stopped', label: tr('已停止'), icon: <CirclePause size={14} />, count: counts.stopped },
    { id: 'favorite', label: tr('已置顶'), icon: <Star size={14} />, count: counts.favorite },
  ]

  return (
    <PanelShell>
      <div className="p-2.5 pb-1">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={tr('搜索实例')}
          prefix={<Search size={13} />}
          suffix={
            query ? (
              <button onClick={() => setQuery('')} aria-label={tr('清除')} className="transition-colors hover:text-ink">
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

      <PanelGroup title={tr('排序')}>
        <Segmented
          block
          size="sm"
          value={sort}
          onChange={(v) => setSort(v as InstanceSort)}
          options={[
            { value: 'recent', label: tr('最近') },
            { value: 'name', label: tr('名称') },
            { value: 'version', label: tr('版本') },
          ]}
        />
      </PanelGroup>

      <PanelDivider />

      <PanelGroup title={tr('工具')}>
        <PanelItem icon={<History size={14} />} label={tr('会话与用量')} onClick={() => push({ name: 'sessionBrowser' })} />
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
        title: tr('无法读取 Bundle'),
        message: parseThrownError(err).message,
      })
      return
    }
    // 凭据值从不随 Bundle 携带:预览里列出导入后需要重新配置的变量,
    // 机器本地变量的值同样会在导入时丢弃。
    const notes: string[] = [tr('Bundle 携带配置与插件记录；插件文件请在导入后通过插件页重新安装。')]
    if (preview.credentials.length > 0) {
      notes.push(tr('导入后需重新配置凭据：{0}。', preview.credentials.join(tr('、'))))
    }
    if (preview.machineOnly.length > 0) {
      notes.push(tr('机器本地变量（{0}）的值不随 Bundle 携带。', preview.machineOnly.join(tr('、'))))
    }
    const ok = await confirm({
      title: tr('导入「{0}」', preview.name),
      // Resolve the `dsh-<ver>` id against the catalog so the dialog shows
      // the display name like every other version surface; the raw id is
      // only the fallback when the catalog does not know the version.
      message: tr('版本 {0} · Runtime {1} · 端口 {2} · {3} 条插件记录。', versions.find((v) => v.id === preview.versionId)?.name ?? preview.versionId, preview.runtimeId, preview.port, preview.pluginCount),
      detail: notes.join(' '),
      confirmLabel: tr('导入'),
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
        notes.push(tr('包含 {0} 条插件记录，可在插件页重新安装。', preview.pluginCount))
      }
      if (credentials.length > 0) {
        notes.push(tr('需重新配置凭据：{0}。', credentials.join(tr('、'))))
      }
      ui.toast({
        kind: 'success',
        title: tr('已导入「{0}」', instance.name),
        message: notes.length > 0 ? notes.join(' ') : undefined,
      })
    } catch (err) {
      ui.toast({
        kind: 'error',
        title: tr('导入 Bundle 失败'),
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

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <PageShell
          title={tr('实例')}
          subtitle={tr('管理独立的 DSH 环境，让不同版本与配置并行工作。')}
          // 卡片网格页：比默认数据宽度更宽，最大化窗口下 3–4 列方片才摆得开。
          maxWidth={1200}
          actions={
            <>
              <Menu
                width={224}
                align="start"
                trigger={({ toggle, menuProps }) => (
                  <Button variant="secondary" onClick={toggle} {...menuProps}>
                    {tr('导入 / 接入')} <ChevronDown size={12} />
                  </Button>
                )}
                items={[
                  { id: 'adopt', label: tr('接入本机 DSH'), icon: <FolderInput size={13} />, onSelect: () => push({ name: 'adopt' }) },
                  { id: 'pack', label: tr('安装整合包'), icon: <Package size={13} />, onSelect: () => push({ name: 'installPack' }) },
                  {
                    id: 'template',
                    label: tr('导入模板'),
                    icon: <FileInput size={13} />,
                    onSelect: () => push({ name: 'importTemplate' }),
                  },
                  {
                    id: 'bundle',
                    label: tr('导入配置（Bundle）'),
                    icon: <FileUp size={13} />,
                    onSelect: () => void importBundle(),
                  },
                ]}
              />
              {instances.length > 0 && <Button variant="primary" onClick={() => useSetupStore.getState().show()}>
                <Plus size={13} />
                {tr('新建实例')}
              </Button>}
            </>
          }
          toolbar={instances.length > 0 ? (
            <>
              <span className="text-sm text-ink-faint">
                {tr('共 {0} 个', visible.length)}{(filter !== 'all' || query.trim()) && ' ' + tr('· 已筛选')}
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
                    { value: 'grid', label: '', icon: <LayoutGrid size={12} />, hint: tr('卡片视图') },
                    { value: 'list', label: '', icon: <Rows3 size={12} />, hint: tr('列表视图') },
                    { value: 'processes', label: tr('进程'), icon: <Activity size={12} />, hint: tr('进程总览') },
                  ]}
                />
              </div>
            </>
          ) : undefined}
        >
          <OfficialDesktopCard />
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
                title={tr('没有匹配的实例')}
                description={tr('试试其他关键词，或清除搜索与筛选条件。')}
                action={
                  <Button variant="secondary" onClick={() => {
                    setQuery('')
                    setFilter('all')
                  }}>
                    {tr('显示全部实例')}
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
