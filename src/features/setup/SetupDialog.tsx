import { LanguageSwitch } from '@/components/ui/LanguageSwitch'
import { reportText } from '@/i18n/reports'
import { tr } from '@/i18n'
import { nodeRequirement, nodeVerdict } from '@/lib/nodeCompatibility'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowRight, Check, Plus, RefreshCw, X } from 'lucide-react'
import { Badge, Button, Field, Input, ProgressBar, Select, Spinner, Switch } from '@/components/ui'
import { Logo } from '@/components/layout/Logo'
import { cn } from '@/lib/cn'
import { freeSpace, isDesktop } from '@/lib/desktop'
import { MIN_WEB_PORT } from '@/lib/ports'
import { formatBytes } from '@/lib/format'
import { MODAL_SCRIM, MODAL_Z, useMotion } from '@/lib/motion'
import { isRuntimeCompatible, pickDefaultRuntime, pickSetupVersion } from '@/lib/wizardDefaults'
import { useCatalogStore } from '@/stores/catalogStore'
import { useInstanceStore } from '@/stores/instanceStore'
import { HUES, hueTone } from '@/lib/hue'
import { useIsDark, useUIStore } from '@/stores/uiStore'
import { LAUNCH_PHASE_LABEL } from '@/types'
import { setupIsBusy, useSetupStore, type SetupStep } from './setupStore'

const STEPS: { id: SetupStep; label: string }[] = [
  { id: 'runtime', get label() { return tr('准备 Node') } },
  { id: 'version', get label() { return tr('准备 DSH') } },
  { id: 'create', get label() { return tr('创建实例') } },
  { id: 'launch', get label() { return tr('启动 DSH') } },
  { id: 'open', get label() { return tr('打开 WebUI') } },
]

const TRANSFER_LABEL: Record<string, string> = {
  get queued() { return tr('等待下载') }, get downloading() { return tr('正在下载') }, get verifying() { return tr('校验完整性') },
  get extracting() { return tr('正在解压') }, get 'installing-deps'() { return tr('安装 DSH 依赖') },
}

export function SetupDialog() {
  const open = useSetupStore((state) => state.open)
  return (
    <AnimatePresence>
      {open && <SetupDialogContent />}
    </AnimatePresence>
  )
}

function SetupDialogContent() {
  const setup = useSetupStore()
  const dark = useIsDark()
  const versions = useCatalogStore((state) => state.versions)
  const runtimes = useCatalogStore((state) => state.runtimes)
  const loading = useCatalogStore((state) => state.loading)
  const versionTransfer = useCatalogStore((state) =>
    setup.versionId ? state.versionTransfers[setup.versionId] : undefined,
  )
  const runtimeTransfer = useCatalogStore((state) =>
    setup.runtimeId ? state.runtimeTransfers[setup.runtimeId] : undefined,
  )
  const instanceStates = useInstanceStore((state) => state.states)
  const panelRef = useRef<HTMLDivElement>(null)
  const { pop, overlay } = useMotion()
  const busy = setupIsBusy(setup.status)
  const locked = busy || !!setup.instanceId
  const version = versions.find((candidate) => candidate.id === setup.versionId)
  const runtime = runtimes.find((candidate) => candidate.id === setup.runtimeId)
  const [free, setFree] = useState<number | null>(null)
  useEffect(() => {
    let active = true
    void freeSpace(setup.root).then((bytes) => {
      if (active) setFree(bytes)
    })
    return () => { active = false }
  }, [setup.root])
  const downloadSize = (version && version.state.kind !== 'installed' ? version.size : 0)
    + (runtime && !runtime.system && runtime.state.kind !== 'installed' ? runtime.size : 0)
  const runtimeOptions = runtimes.filter((item) => item.state.kind !== 'removing' && !!version && isRuntimeCompatible(item, version))

  useEffect(() => {
    if (!setup.open) return
    const previous = document.activeElement as HTMLElement | null
    useUIStore.getState().pushOverlay()
    const timer = window.setTimeout(() => panelRef.current?.focus(), 0)
    return () => {
      window.clearTimeout(timer)
      useUIStore.getState().popOverlay()
      if (previous?.isConnected) previous.focus()
    }
  }, [setup.open])

  useEffect(() => {
    if (!setup.open || busy || setup.instanceId || (setup.versionId && setup.runtimeId)) return
    const nextVersion = version ?? pickSetupVersion(versions, runtimes)
    const nextRuntime = nextVersion && pickDefaultRuntime(runtimes, nextVersion)
    if (nextVersion && nextRuntime) {
      setup.configure({ versionId: nextVersion.id, runtimeId: nextRuntime.id })
    }
  }, [setup.open, busy, setup.instanceId, setup.versionId, setup.runtimeId, setup.configure, version, versions, runtimes])

  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      if (busy) setup.cancel()
      else setup.close()
    }
    if (event.key !== 'Tab') return
    const controls = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [tabindex="0"]',
    ) ?? []).filter((element) => element.offsetParent !== null)
    const first = controls[0]
    const last = controls[controls.length - 1]
    if (!first) {
      event.preventDefault()
      return
    }
    if (event.shiftKey && (document.activeElement === first || document.activeElement === panelRef.current)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panelRef.current)) {
      event.preventDefault()
      first.focus()
    }
  }

  const goToInstance = () => {
    if (!setup.instanceId) return
    setup.close()
    useUIStore.getState().navigate({ name: 'instance', id: setup.instanceId })
  }

  const transfer = setup.step === 'runtime' ? runtime?.state : version?.state
  const liveTransfer = setup.step === 'runtime' ? runtimeTransfer : versionTransfer
  const launch = setup.instanceId ? instanceStates[setup.instanceId] : undefined
  let progress = setup.progress
  let detail = setup.detail
  if (setup.step === 'runtime' || setup.step === 'version') {
    const kind = liveTransfer?.stage ?? transfer?.kind
    detail =
      setup.step === 'version' && versionTransfer?.detail
        ? reportText(versionTransfer.detail)
        : kind
          ? TRANSFER_LABEL[kind] ?? ''
          : ''
    progress = liveTransfer?.progress ?? (transfer && 'progress' in transfer ? transfer.progress : null)
    if (kind === 'downloading') {
      const bytesDone =
        liveTransfer?.bytesDone ?? (transfer?.kind === 'downloading' ? transfer.bytesDone : 0)
      const bytesPerSec =
        liveTransfer?.bytesPerSec ?? (transfer?.kind === 'downloading' ? transfer.bytesPerSec : 0)
      detail += ` · ${formatBytes(bytesDone)} · ${formatBytes(bytesPerSec)}/s`
    }
  }
  if (setup.step === 'launch') {
    detail = launch?.phase ? LAUNCH_PHASE_LABEL[launch.phase] : tr('等待服务就绪')
    progress = launch?.progress ?? null
  }
  const completion = {
    create: tr('实例已创建，可随时从实例页启动。'),
    launch: isDesktop ? tr('实例已启动。') : tr('模拟流程已完成，可在桌面版中准备真实环境。'),
    open: tr('实例已就绪，WebUI 已打开。'),
  }
  const steps = STEPS.slice(0, STEPS.findIndex(({ id }) => id === setup.lastStep) + 1)
  const stepIndex = STEPS.findIndex((step) => step.id === setup.step)
  const canRun = !!version && !version.pendingPublish && !!runtime && !!setup.name.trim() && isRuntimeCompatible(runtime, version)

  return (
    <motion.div className={`fixed inset-0 ${MODAL_Z} flex items-center justify-center p-4 sm:p-6`}>
          <motion.div variants={overlay} initial="hidden" animate="show" exit="out" className={MODAL_SCRIM} />
          <motion.div
            ref={panelRef} variants={pop} initial="hidden" animate="show" exit="out"
            role="dialog" aria-modal="true" aria-labelledby="setup-title" aria-describedby="setup-description"
            tabIndex={-1} onKeyDown={handleKey}
            className="relative flex max-h-full w-full max-w-[620px] flex-col overflow-hidden rounded-lg bg-surface-raised shadow-pop ring-1 ring-inset ring-line outline-none"
          >
            <header className="flex items-center gap-3 border-b border-line px-5 py-4">
              <Logo size={28} />
              <div className="min-w-0 flex-1">
                <h2 id="setup-title" className="text-lg font-semibold text-ink">{tr('新建实例')}</h2>
                <p id="setup-description" className="mt-1 text-sm text-ink-muted">{tr('自动匹配 Node，缺少的组件会在创建时下载。')}</p>
              </div>
              {!locked && <LanguageSwitch onSwitch={setup.refreshSuggestedName} />}
              <Button variant="ghost" aria-label={busy ? tr('取消创建') : tr('关闭新建实例')} disabled={setup.status === 'cancelling'} onClick={busy ? setup.cancel : setup.close}>
                <X size={16} />
              </Button>
            </header>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
              {!isDesktop && <Badge tone="warn">{tr('浏览器预览 · 下载与启动使用模拟数据')}</Badge>}
              {!locked && (
                <>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={tr('实例名称')}>
                      <Input aria-label={tr('实例名称')} value={setup.name} onChange={(e) => setup.configure({ name: e.target.value })} />
                    </Field>
                    <Field label={tr('DSH 版本')}>
                      <Select aria-label={tr('DSH 版本')} value={setup.versionId} onChange={(e) => setup.configure({ versionId: e.target.value })}>
                        <option disabled value="">{tr('请选择 DSH 版本')}</option>
                        {versions.filter((item) => !item.pendingPublish && item.state.kind !== 'removing').map((item) => (
                          <option key={item.id} value={item.id}>{item.name} · {item.state.kind === 'installed' ? tr('已安装') : tr('需下载')}</option>
                        ))}
                      </Select>
                    </Field>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-sm text-ink-muted" aria-live="polite">
                    <span>
                      {loading ? tr('正在加载版本和运行时…') : !version || version.pendingPublish ? tr('请选择可用的 DSH 版本。')
                        : !runtime ? runtimeOptions.length ? tr('请在高级设置中选择 Node。') : tr('需要 Node {0}，请改选 DSH 版本。', nodeRequirement(version))
                        : `${runtime.system ? tr('系统') + ' ' : ''}Node ${runtime.version}${runtime.state.kind === 'installed' ? tr('（已安装）') : tr('（需下载）')}${nodeVerdict(runtime, version) === 'unknown' ? ' ' + tr('· 兼容性未验证') : ''}`}
                    </span>
                    {(!version || !runtime || version.pendingPublish) && (
                      <Button size="sm" disabled={loading} onClick={() => void useCatalogStore.getState().load()}>
                        <RefreshCw size={12} />{tr('重新加载')}
                      </Button>
                    )}
                  </div>

                  {free !== null && free < downloadSize && (
                    <p role="alert" className="text-sm text-warn">
                      {tr('所在盘只剩')} {formatBytes(free)}{tr('，待下载组件约')} {formatBytes(downloadSize)}{tr('。请先清理空间或在「设置 → 存储」更换目录。')}
                    </p>
                  )}
                  <details className="rounded-lg bg-surface-sunken p-3 text-sm text-ink-muted ring-1 ring-inset ring-line">
                    <summary className="cursor-pointer font-medium text-ink">
                      <span>{tr('高级设置')}</span>
                      <span className="ml-2 font-normal text-ink-faint">
                        {setup.autoPort ? tr('自动端口') : tr('端口 {0}', setup.port || tr('未填写'))}
                        {setup.apiInheritance === 'default' ? ' ' + tr('· 继承全局模型配置') : ' ' + tr('· 自行配置模型')}
                      </span>
                    </summary>
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                      <Field label={tr('Node 运行时')}>
                        <Select aria-label={tr('Node 运行时')} value={setup.runtimeId} onChange={(e) => setup.configure({ runtimeId: e.target.value })}>
                          <option disabled value="">{tr('请选择 Node')}</option>
                          {runtimeOptions.map((item) => (
                            <option key={item.id} value={item.id}>{item.system ? tr('系统') + ' ' : ''}Node {item.version}{item.lts ? ' LTS' : ''} · {item.state.kind === 'installed' ? tr('已安装') : tr('需下载')}</option>
                          ))}
                        </Select>
                      </Field>
                      <Field label={tr('备注')}>
                        <Input aria-label={tr('备注')} value={setup.note} onChange={(e) => setup.configure({ note: e.target.value })} />
                      </Field>
                      <div className="flex items-center gap-2">
                        <Switch label={tr('自动分配端口')} checked={setup.autoPort} onChange={(autoPort) => setup.configure({ autoPort })} />
                        {tr('自动分配端口')}
                      </div>
                      <div className="flex items-center gap-2">
                        <Switch label={tr('继承全局模型配置')} checked={setup.apiInheritance === 'default'} onChange={(v) => setup.configure({ apiInheritance: v ? 'default' : 'none' })} />
                        {tr('继承全局模型配置')}
                      </div>
                      {!setup.autoPort && (
                        <Field label={tr('固定端口')} className="sm:col-span-2">
                          <Input aria-label={tr('固定端口')} type="number" min={MIN_WEB_PORT} max={65535} value={setup.port || ''} onChange={(e) => setup.configure({ port: Number(e.target.value) })} />
                        </Field>
                      )}
                      <div className="flex items-center gap-2 sm:col-span-2">
                        {tr('标识色')}
                        {HUES.map(({ id, label }) => (
                          <button key={id} aria-label={label} aria-pressed={id === setup.hue}
                            onClick={() => setup.configure({ hue: id })}
                            className="flex h-5 w-5 items-center justify-center rounded-full text-white"
                            style={{ background: hueTone(id, dark).solid }}>
                            {id === setup.hue && <Check size={13} />}
                          </button>
                        ))}
                      </div>
                      <p className="break-all sm:col-span-2">{tr('数据目录')} {setup.root}</p>
                    </div>
                  </details>
                </>
              )}

              {locked && <p className="truncate text-sm font-medium text-ink">{setup.name} · DSH {version?.name} · Node {runtime?.version}</p>}
              {(busy || setup.instanceId) && <ol aria-label={tr('准备步骤')} className="space-y-2">
                {steps.map((step, index) => {
                  const done = setup.status === 'complete' || (setup.status !== 'idle' && index < stepIndex)
                  const active = busy && index === stepIndex
                  return (
                    <li key={step.id} className={cn('flex items-center gap-3 rounded px-3 py-2 text-sm', active ? 'bg-accent-soft text-accent-ink' : 'text-ink-muted')}>
                      <span className={cn('flex h-5 w-5 shrink-0 items-center justify-center rounded-full', done ? 'bg-ok/10 text-ok' : 'bg-surface-sunken text-ink-faint')}>
                        {done ? <Check size={12} /> : active ? <Spinner size={12} /> : index + 1}
                      </span>
                      <span className="font-medium">{step.label}</span>
                      {active && <span className="ml-auto min-w-0 truncate text-xs">{detail}</span>}
                    </li>
                  )
                })}
              </ol>}
              {busy && <ProgressBar value={progress ?? 0} indeterminate={progress === null} />}

              <div aria-live="polite" aria-atomic="true" className="empty:hidden">
                {setup.error && <p role="alert" className="whitespace-pre-wrap rounded bg-danger/10 p-3 text-sm leading-relaxed text-danger">{setup.error}</p>}
                {setup.status === 'cancelled' && <p className="text-sm text-ink-muted">{tr('已取消。')}{setup.instanceId ? tr('已创建的实例已停止并保留，可继续启动同一个实例。') : tr('已安装的共享组件已保留，可继续准备。')}</p>}
                {setup.status === 'cancelling' && <p className="text-sm text-ink-muted">{tr('正在取消当前操作并确认进程退出…')}</p>}
                {setup.status === 'complete' && <p className="rounded bg-ok/10 p-3 text-sm text-ok">{completion[setup.lastStep]}</p>}
              </div>
            </div>

            <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line bg-surface-sunken/60 px-5 py-3">
              {!busy && !setup.instanceId && (
                <Button variant="secondary" disabled={!canRun || loading} onClick={() => void setup.run(false)}>{tr('仅创建')}</Button>
              )}
              {!busy && setup.instanceId && <Button onClick={goToInstance}>{tr('查看实例')}<ArrowRight size={12} /></Button>}
              {busy ? (
                <Button disabled={setup.status === 'cancelling'} onClick={setup.cancel}>{tr('取消准备')}</Button>
              ) : setup.status !== 'complete' ? (
                <Button variant="primary" disabled={!canRun || loading} onClick={() => void setup.run()}>
                  <Plus size={13} />{setup.instanceId ? tr('继续') : tr('创建并启动')}
                </Button>
              ) : <Button variant="primary" onClick={setup.close}>{tr('完成')}</Button>}
            </footer>
          </motion.div>
        </motion.div>
  )
}
