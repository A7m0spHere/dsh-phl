import { useEffect, useState } from 'react'
import { ArrowLeft, Github, Package2 } from 'lucide-react'
import { openExternal } from '@/lib/desktop'
import { formatDate } from '@/lib/format'
import { parseThrownError } from '@/lib/errorCodes'
import { isProtectedPlugin, type InstalledPluginSelection } from '@/lib/pluginIdentity'
import { repository } from '@/services'
import { latestRelease, PLUGIN_CATEGORY_LABELS, type InstalledPlugin, type Plugin, type PluginCategory, type PluginChannelVersion } from '@/types'
import { Badge, Button, Dropdown, Field, Select } from '@/components/ui'
import { PageShell } from '@/components/layout/Page'
import { InstanceTile } from '@/components/instance'
import { AuthorBadge, PluginAvatar, Popularity, SourceBadge, TransferInline } from './visuals'
import { PluginMatrix } from './PluginMatrix'
import { stableUpdateState } from './updateState'

/** The props the detail view needs; all state stays in PluginsPage. */
export interface PluginDetailProps {
  detail: Plugin
  instance:
    | { id: string; name: string; hue: number; profile: string; versionId: string }
    | undefined
  instances: { id: string; name: string }[]
  scope: string
  repoShots: string[]
  installed?: InstalledPlugin
  installing: boolean
  setDetailId: (id: string | null) => void
  setScope: (id: string) => void
  onInstall: (id: string, requestedVersion?: string, selection?: InstalledPluginSelection) => void
  onRequireInstance: (run: (target: { id: string }) => void) => void
  onCreateInstance: () => void
}

const CHANNEL_LABELS = { stable: '稳定版', beta: '测试版', alpha: '开发版' } as const

export function PluginDetailView(props: PluginDetailProps) {
  const {
    detail,
    instance,
    instances,
    scope,
    repoShots,
    installed,
    installing,
    setDetailId,
    setScope,
    onInstall,
    onRequireInstance,
    onCreateInstance,
  } = props
  const installedVersion = installed?.version
  const detailNpmPkg = detail.source.kind === 'npm' ? detail.source.pkg : null
  const [channels, setChannels] = useState<PluginChannelVersion[] | null>(null)
  const [selection, setSelection] = useState('')
  const [channelError, setChannelError] = useState<string | null>(null)
  const [request, setRequest] = useState(0)
  const canChooseChannel = detail.source.kind !== 'tarball'
  useEffect(() => {
    if (!canChooseChannel) return
    let active = true
    setChannels(null)
    setSelection('')
    setChannelError(null)
    void repository.listPluginChannels(detail).then((items) => {
      if (!active) return
      setChannels(items)
      setSelection(items.find((item) => item.channel === 'stable')?.version ?? '')
    }, (err) => {
      if (active) setChannelError(parseThrownError(err).message)
    })
    return () => { active = false }
  }, [detail, canChooseChannel, request])
  const choice = channels?.find((item) => item.version === selection)
  const selectedLabel = choice?.label ?? (!canChooseChannel ? latestRelease(detail)?.version : undefined)
  const alreadyInstalled = !!installedVersion && (installedVersion === selectedLabel || !canChooseChannel)
  const offerDefaultBranch = detail.source.kind === 'github' && !installedVersion &&
    !choice && (channelError !== null || channels?.length === 0)
  const requestedVersion = offerDefaultBranch ? 'HEAD' : choice?.version
  const updating = installed && choice?.channel === 'stable' &&
    stableUpdateState(installed.version, choice.version) === 'available'
  const installLabel = offerDefaultBranch ? '安装默认分支（版本可能变化）'
    : updating ? `更新到 ${selectedLabel}` : ('安装 ' + (selectedLabel ?? '')).trim()

  return (
    <PageShell
      title={
        <span className="flex items-center gap-2.5">
          <button
            title="返回插件库"
            aria-label="返回插件库"
            onClick={() => setDetailId(null)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-surface text-ink-muted ring-1 ring-inset ring-line transition-colors duration-150 hover:bg-surface-hover hover:text-ink"
          >
            <ArrowLeft size={14} />
          </button>
          <button
            className="text-base text-ink-faint transition-colors duration-150 hover:text-ink"
            onClick={() => setDetailId(null)}
          >
            插件库
          </button>
          <span className="text-base text-ink-faint/50">/</span>
          <span className="max-w-[320px] truncate text-lg font-medium text-ink">{detail.name}</span>
        </span>
      }
    >
      <div className="flex flex-col gap-4 xl:flex-row">
        <div className="min-w-0 flex-1">
          <div className="rounded-lg bg-surface p-4 ring-1 ring-inset ring-line">
            <div className="flex items-start gap-3">
              <PluginAvatar plugin={detail} size={44} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <h2 className="text-lg font-medium text-ink">{detail.name}</h2>
                  {detail.official && <Badge tone="accent">官方</Badge>}
                  <SourceBadge plugin={detail} />
                  {detail.catalogs?.map((source) => <Badge key={source} tone="neutral">{source}</Badge>)}
                  <Badge tone="outline">
                    {PLUGIN_CATEGORY_LABELS[detail.category as PluginCategory] ?? detail.category}
                  </Badge>
                </div>
                <p className="mt-2 text-base leading-relaxed text-ink">{detail.summary}</p>
                {detail.summaryEn && (
                  <p className="mt-1 text-sm leading-relaxed text-ink-faint">{detail.summaryEn}</p>
                )}
                <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-ink-faint">
                  <AuthorBadge plugin={detail} />
                  <Popularity plugin={detail} />
                  {detail.addedAt && (
                    <>
                      <span className="text-ink-faint/50">·</span>
                      <span>收录于 {formatDate(detail.addedAt)}</span>
                    </>
                  )}
                </div>
                {(detail.repoUrl || detail.source.kind === 'npm') && (
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    {detail.repoUrl && (
                      <button
                        className="inline-flex items-center gap-1 text-sm text-accent-ink hover:underline"
                        onClick={() => void openExternal(detail.repoUrl!)}
                      >
                        <Github size={12} />
                        仓库主页
                      </button>
                    )}
                    {detailNpmPkg && (
                      <button
                        className="inline-flex items-center gap-1 text-sm text-accent-ink hover:underline"
                        onClick={() =>
                          void openExternal(`https://www.npmjs.com/package/${detailNpmPkg}`)
                        }
                      >
                        <Package2 size={12} />
                        npm 页面
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
            {instance && <TransferInline instanceId={instance.id} pluginId={detail.id} />}
          </div>

          {(() => {
            const shots = [
              ...(detail.screenshots ?? []),
              ...repoShots.filter((u) => !(detail.screenshots ?? []).includes(u)),
            ]
            if (shots.length === 0) return null
            return (
              <div className="mt-4">
                <div className="text-sm font-medium text-ink">效果预览</div>
                <div className="mt-2 flex gap-3 overflow-x-auto pb-1">
                  {shots.map((src) => (
                    <button
                      key={src}
                      className="shrink-0 overflow-hidden rounded-lg bg-surface-sunken ring-1 ring-inset ring-line transition-shadow duration-200 hover:shadow-lift"
                      onClick={() => void openExternal(src)}
                      title="点击查看原图"
                    >
                      <img
                        src={src}
                        alt={`${detail.name} 效果图`}
                        loading="lazy"
                        className="h-48 max-w-[420px] object-contain"
                        onError={(e) => {
                          ;(e.currentTarget.parentElement as HTMLElement).style.display = 'none'
                        }}
                      />
                    </button>
                  ))}
                </div>
                {!detail.screenshots?.length && (
                  <div className="mt-1 text-xs text-ink-faint">来自插件仓库的 README</div>
                )}
              </div>
            )
          })()}
        </div>

        <div className="w-full shrink-0 xl:w-72">
          <div className="rounded-lg bg-surface p-4 ring-1 ring-inset ring-line">
            <div className="text-sm font-medium text-ink">安装到</div>
            {instance ? (
              <>
                <div className="mt-2 flex items-center gap-2">
                  <InstanceTile name={instance.name} hue={instance.hue} size={28} />
                  <Dropdown
                    ariaLabel="安装到实例"
                    className="min-w-0 flex-1"
                    value={scope}
                    onChange={setScope}
                    options={instances.map((i) => ({ value: i.id, label: i.name }))}
                  />
                </div>
                <div className="mt-2 text-sm leading-relaxed text-ink-faint">
                  插件只装入这个实例的 profile（{instance.profile}），不影响其他实例。
                </div>
                <div className="mt-3">
                  {installedVersion && <Badge tone="neutral">当前版本 {installedVersion}</Badge>}
                  {canChooseChannel && (
                    <div className="mt-2 space-y-2">
                      <Field label="版本通道">
                        <Select value={selection} onChange={(event) => setSelection(event.target.value)} disabled={installing || !channels?.length}>
                          <option value="">{channels ? '请选择可用版本' : channelError ? '查询失败' : '正在查询版本…'}</option>
                          {channels?.map((item) => (
                            <option key={item.channel} value={item.version}>{CHANNEL_LABELS[item.channel]} · {item.label}</option>
                          ))}
                        </Select>
                      </Field>
                      {channelError && <div className="text-xs text-warn">版本查询失败。<Button size="xs" variant="ghost" onClick={() => setRequest((n) => n + 1)}>重试</Button></div>}
                      {channels?.length === 0 && <p className="text-xs text-ink-faint">该来源暂无可选版本。</p>}
                    </div>
                  )}
                  {(installed || choice) && (
                    <PluginTechnicalInfo
                      key={JSON.stringify([instance.id, instance.versionId, detail.id, installed?.registryId, installedVersion])}
                      instanceId={instance.id}
                      installed={installed}
                      choice={choice}
                    />
                  )}
                  <Button className="mt-2" variant="primary" block
                    disabled={installing || alreadyInstalled || (installed && isProtectedPlugin(installed)) || (canChooseChannel && !requestedVersion)}
                    onClick={() => onRequireInstance((target) => onInstall(target.id, requestedVersion, updating ? installed : undefined))}>
                    {installing ? '正在安装…' : alreadyInstalled ? '已安装此版本' : installLabel}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <div className="mt-2 text-sm leading-relaxed text-ink-faint">
                  插件必须装入某个实例的 profile。创建实例后回来，一键安装到这里。
                </div>
                <Button variant="primary" block className="mt-3" onClick={onCreateInstance}>
                  新建实例
                </Button>
              </>
            )}
          </div>
          <PluginMatrix key={detail.id} catalogPlugin={detail} stableRelease={channels?.find((item) => item.channel === 'stable')} />
        </div>
      </div>
    </PageShell>
  )
}

/** Only the explicit details disclosure asks for installed metadata. */
function PluginTechnicalInfo({ instanceId, installed, choice }: {
  instanceId: string
  installed?: InstalledPlugin
  choice?: PluginChannelVersion
}) {
  const [open, setOpen] = useState(false)
  const [range, setRange] = useState<string | null>()
  useEffect(() => {
    if (!open || !installed) return
    let active = true
    setRange(undefined)
    void repository.installedPluginCompat(instanceId).then((rows) => {
      if (!active) return
      const row = rows.find((r) => r.installedVersion === installed.version &&
        (installed.registryId ? r.registryId === installed.registryId : r.pluginId === installed.pluginId))
      setRange(row?.engineRange ?? null)
    }, () => {
      if (active) setRange(null)
    })
    return () => { active = false }
  }, [open, instanceId, installed])

  return (
    <details className="mt-2 break-words text-xs leading-relaxed text-ink-faint"
      onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer">技术信息</summary>
      <p className="mt-1">插件声明的 engines.dsh 范围，实际加载结果以 DSH 为准。</p>
      {installed && <p>已装 {installed.version} · {range === undefined ? '正在读取…' : range || '未获取到声明'}</p>}
      {choice && <p>所选 {choice.label} · {choice.dshRange || '未获取到声明'}</p>}
    </details>
  )
}
