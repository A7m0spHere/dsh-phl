import { tr } from '@/i18n'
import { Blocks, RotateCcw, Search } from 'lucide-react'
import { motion } from 'motion/react'
import { formatCount } from '@/lib/format'
import { useTruncated } from '@/lib/hooks'
import { useMotion } from '@/lib/motion'
import { useCatalogStore } from '@/stores'
import type { PluginCatalogOrigin } from '@/services'
import { PLUGIN_CATEGORY_LABELS, type Plugin, type PluginCategory } from '@/types'
import { Badge, Button, Dropdown, EmptyState, Input, Notice, Skeleton, Tooltip } from '@/components/ui'
import { RegistryCard } from './RegistryCard'

/** 把回退链里的 base URL 翻成人话；未知源退化为 hostname。 */
function catalogSourceLabel(servedFrom: string): string {
  if (servedFrom === 'cache') return tr('本地缓存')
  if (servedFrom === 'https://awesome-dsh-plugin.com') return tr('官方源')
  if (servedFrom === 'https://dsh-ai.org') return tr('国内镜像（dsh-ai.org）')
  if (servedFrom === 'https://awesome-dsh-plugin.github.io/awesome-dsh-plugin')
    return tr('GitHub Pages 镜像')
  try {
    return new URL(servedFrom).hostname
  } catch {
    return servedFrom
  }
}

/** 目录来源行：窄窗口下截断，悬停才揭示完整来源（真截断才提示）。 */
function CatalogOriginHint({ origin }: { origin: PluginCatalogOrigin }) {
  const [ref, truncated] = useTruncated<HTMLSpanElement>()
  const text =
    tr('目录来自 {0}', catalogSourceLabel(origin.servedFrom)) +
    (origin.updated ? ' ' + tr('· 更新于 {0}', origin.updated) : '')
  return (
    <Tooltip content={truncated ? text : ''} className="min-w-0">
      <span ref={ref} className="truncate">
        {text}
      </span>
    </Tooltip>
  )
}

export interface PluginRegistryViewProps {
  instance: { id: string } | undefined
  pluginsOffline: boolean
  pluginsError: string | null
  pluginsOrigin: PluginCatalogOrigin | null
  catalogLoading: boolean
  catalogCount: number
  query: string
  setQuery: (v: string) => void
  category: string
  setCategory: (v: string) => void
  source: string
  setSource: (v: string) => void
  sort: string
  setSort: (v: string) => void
  categories: string[]
  registryCount: number
  shown: Plugin[]
  onLoadMore: () => void
  onResetFilters: () => void
  installedVersionFor: (pluginId: string) => string | undefined
  onSelect: (id: string) => void
}

/**
 * The plugin-market shell (§M4): provenance/offline notices, the search +
 * filter + sort bar, the paged card grid, load-more, and the no-match empty
 * state. Filtering/sorting/paging are computed by the parent and passed in as
 * props, so this stays a pure view of the current selection.
 */
export function PluginRegistryView(p: PluginRegistryViewProps) {
  const { t, scale } = useMotion()
  const riseShift = scale === 0 ? 0 : 8
  const reload = () => void useCatalogStore.getState().load()
  return (
    <>
      {p.pluginsOffline && (
        <Notice
          tone="warn"
          title={tr('在线插件目录暂时不可用')}
          className="mb-4"
          action={
            <Button size="sm" variant="secondary" onClick={reload}>
              {tr('重试')}
            </Button>
          }
        >
          {p.pluginsError || tr('无法连接任何发布源')}{tr('。已安装的插件不受影响，恢复连接后重试即可浏览插件库。')}
        </Notice>
      )}
      {p.pluginsOrigin?.fromCache && (
        <Notice
          tone="warn"
          title={tr('在线目录全部不可用，当前展示离线缓存')}
          className="mb-4"
          action={
            <Button size="sm" variant="secondary" onClick={reload}>
              {tr('重试')}
            </Button>
          }
        >
          {tr('这份目录是上次成功获取时存下的')}
          {p.pluginsOrigin.updated ? tr('（数据更新于 {0}）', p.pluginsOrigin.updated) : ''}{tr('，可能缺少新收录或已下架的插件。安装仍会联网取包，不受影响。')}
        </Notice>
      )}
      {p.pluginsOrigin && !p.pluginsOrigin.fromCache && p.pluginsOrigin.usedFallback && (
        <Notice
          tone="info"
          title={tr('已切换到备用目录源：{0}', catalogSourceLabel(p.pluginsOrigin.servedFrom))}
          className="mb-4"
          action={
            <Button size="sm" variant="secondary" onClick={reload}>
              {tr('重试原源')}
            </Button>
          }
        >
          {tr('你配置的下载源暂时不可用，本次目录由备用源提供，更新时效可能稍逊。')}
        </Notice>
      )}
      {!!p.pluginsOrigin?.sources?.length && (
        <div aria-label={tr('插件目录来源')} className="mb-3 flex flex-wrap items-center gap-1.5">
          {p.pluginsOrigin.sources.map((source) => (
            <Badge key={source.name} tone={source.state === 'live' ? 'neutral' : 'warn'}>
              {source.name} · {source.state === 'unavailable' ? tr('暂不可用') : source.state === 'cache'
                ? tr('缓存') + ' ' + source.count : source.count}
            </Badge>
          ))}
        </div>
      )}
      {p.catalogLoading && p.catalogCount === 0 ? (
        <div className="space-y-2" aria-hidden>
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-[92px]" />
          ))}
        </div>
      ) : (
        <>
          <motion.div
            initial={{ opacity: 0, y: riseShift }}
            animate={{ opacity: 1, y: 0 }}
            transition={t(0.24)}
            className="mb-3 rounded-lg bg-surface p-4 ring-1 ring-inset ring-line"
          >
            <div className="text-base font-medium text-ink">{tr('搜索插件')}</div>
            <div className="mt-3 grid items-center gap-x-4 gap-y-2.5 sm:grid-cols-2">
              <label className="flex min-w-0 items-center gap-2.5">
                <span className="w-14 shrink-0 text-sm text-ink-muted">{tr('名称')}</span>
                <Input
                  value={p.query}
                  onChange={(e) => p.setQuery(e.target.value)}
                  placeholder={tr('按名称、简介或作者搜索')}
                  prefix={<Search size={13} />}
                  className="min-w-0 flex-1"
                />
              </label>
              <label className="flex min-w-0 items-center gap-2.5">
                <span className="w-14 shrink-0 text-sm text-ink-muted">{tr('分类')}</span>
                <Dropdown
                  ariaLabel={tr('分类')}
                  className="min-w-0 flex-1"
                  value={p.category}
                  onChange={p.setCategory}
                  options={[
                    { value: 'all', label: tr('全部分类') },
                    ...p.categories.map((c) => ({
                      value: c,
                      label: (PLUGIN_CATEGORY_LABELS[c as PluginCategory] ?? c) as string,
                    })),
                  ]}
                />
              </label>
              <label className="flex min-w-0 items-center gap-2.5">
                <span className="w-14 shrink-0 text-sm text-ink-muted">{tr('来源')}</span>
                <Dropdown
                  ariaLabel={tr('来源')}
                  className="min-w-0 flex-1"
                  value={p.source}
                  onChange={p.setSource}
                  options={[
                    { value: 'all', label: tr('全部来源') },
                    { value: 'npm', label: tr('npm 包') },
                    { value: 'github', label: tr('GitHub 源码') },
                    { value: 'tarball', label: tr('预构建包') },
                  ]}
                />
              </label>
              <label className="flex min-w-0 items-center gap-2.5">
                <span className="w-14 shrink-0 text-sm text-ink-muted">{tr('排序')}</span>
                <Dropdown
                  ariaLabel={tr('排序')}
                  className="min-w-0 flex-1"
                  value={p.sort}
                  onChange={p.setSort}
                  options={[
                    { value: 'recommended', label: tr('最多安装') },
                    { value: 'stars', label: tr('最多星标') },
                    { value: 'newest', label: tr('最近收录') },
                  ]}
                />
              </label>
            </div>
            <div className="mt-3 flex items-center justify-between border-t border-line/70 pt-3">
              <div className="flex min-w-0 items-baseline gap-2 text-sm text-ink-faint">
                <span className="shrink-0">
                  {tr('共')} {tr('{0} 个插件', formatCount(p.registryCount))}
                  {p.registryCount > p.shown.length && tr('，当前显示 {0} 个', p.shown.length)}
                </span>
                {p.pluginsOrigin && !p.pluginsOffline && (
                  <CatalogOriginHint origin={p.pluginsOrigin} />
                )}
              </div>
              <Button size="sm" variant="ghost" onClick={p.onResetFilters}>
                <RotateCcw size={12} />
                {tr('重置条件')}
              </Button>
            </div>
          </motion.div>

          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={t(0.16)}
            className="space-y-2"
          >
            {p.shown.map((plugin) => (
              <RegistryCard
                key={plugin.id}
                plugin={plugin}
                instanceId={p.instance?.id}
                installedVersion={p.installedVersionFor(plugin.id)}
                onSelect={p.onSelect}
              />
            ))}
          </motion.div>
          {p.registryCount > p.shown.length && (
            <div className="mt-3 flex justify-center">
              <Button variant="secondary" onClick={p.onLoadMore}>
                {tr('加载更多（还有 {0} 个）', formatCount(p.registryCount - p.shown.length))}
              </Button>
            </div>
          )}
          {p.registryCount === 0 && (
            <EmptyState
              icon={<Blocks size={20} />}
              title={tr('没有匹配的插件')}
              description={tr('换个关键词，或清除分类筛选。')}
            />
          )}
        </>
      )}
    </>
  )
}
