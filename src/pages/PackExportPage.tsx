import { tr } from '@/i18n'
import { parseThrownError } from '@/lib/errorCodes'
import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, ArrowLeft, Check, Download, ShieldCheck } from 'lucide-react'
import {
  choosePackSavePath,
  exportInstancePack,
  previewInstancePackExport,
  type PackExportOptions,
  type RemotePackExportPlan,
} from '@/lib/desktop'
import { isDesktop } from '@/lib/desktopCore'
import { useUIStore } from '@/stores'
import { Badge, Button, Card, Checkbox, EmptyState, ProgressBar, SectionCard, Skeleton, Spinner } from '@/components/ui'
import { PageShell } from '@/components/layout/Page'

/**
 * "导出整合包" (P1-3): the confirmation screen for `.phlpack` export. It shows
 * the chosen payload and the limits of the automatic filters. Embedded plugin
 * files and conversation history each require a separate explicit opt-in.
 */
export function PackExportPage({ id }: { id: string }) {
  const push = useUIStore((s) => s.push)
  const confirm = useUIStore((s) => s.confirm)
  const toast = useUIStore((s) => s.toast)
  const navigate = useUIStore((s) => s.navigate)

  const [plan, setPlan] = useState<RemotePackExportPlan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [embed, setEmbed] = useState<Set<string>>(new Set())
  const [includeSessions, setIncludeSessions] = useState(false)
  const [working, setWorking] = useState(false)
  const [progress, setProgress] = useState(0)
  const exportController = useRef<AbortController | null>(null)
  const exportStarting = useRef(false)

  const missingEmbeds = plan?.plugins.filter((p) => !p.registryAvailable && (!p.registryId.trim() || !embed.has(p.registryId))) ?? []

  useEffect(() => {
    let alive = true
    setPlan(null)
    setError(null)
    setEmbed(new Set())
    setIncludeSessions(false)
    if (isDesktop) {
      previewInstancePackExport(id)
        .then((p) => {
          if (!alive) return
          setPlan(p)
        })
        .catch((e) => alive && setError(parseThrownError(e).message))
    }
    return () => {
      alive = false
      exportController.current?.abort()
    }
  }, [id])

  const startExport = async () => {
    if (!plan || plan.instanceId !== id || missingEmbeds.length || exportStarting.current) return
    exportStarting.current = true
    try {
      const embedded = plan.plugins.filter((p) => p.registryId.trim() && embed.has(p.registryId))
      if (embedded.length > 0) {
        const ok = await confirm({
          title: tr('把插件文件放进整合包？'),
          message: tr('已选插件：{0}。', embedded.map((p) => p.pluginId).join(tr('、'))),
          detail: tr('请确认你有权分发这些插件，并检查文件内容是否包含私有代码、配置或密钥。PHL 只排除已识别的凭据变量值和符合规则的文件名，不扫描文件正文。'),
          tone: 'danger',
          confirmLabel: tr('确认内置所选插件'),
        })
        if (!ok) return
      }
      let sessionsPrivacyAck = false
      if (includeSessions && plan.sessionCount > 0) {
        const ok = await confirm({
          title: tr('包含历史对话？'),
          message: tr('历史对话可能包含：用户输入、文件内容、项目路径、工具调用结果、私有代码，以及 Token 等敏感信息。'),
          detail: tr('分享整合包前请确认你了解相关隐私风险。'),
          tone: 'danger',
          confirmLabel: tr('我已了解，包含对话'),
        })
        if (!ok) return
        sessionsPrivacyAck = true
      }
      const dest = await choosePackSavePath(plan.name)
      if (!dest) return
      const options: PackExportOptions = {
        embedRegistryIds: embedded.map((p) => p.registryId),
        includeSessions,
        sessionsPrivacyAck,
      }
      setWorking(true)
      setProgress(0.4)
      exportController.current = new AbortController()
      const report = await exportInstancePack(id, dest, options, exportController.current.signal)
      setProgress(1)
      // §12: if the core tree-walker withheld secret-named files from any
      // embedded plugin / the session tree, say exactly which — a pack that
      // silently drops them would be a surprise on the receiving end.
      if (report.secretFilesWithheld.length > 0) {
        toast({
          kind: 'warn',
          title: tr('已扣下疑似凭据文件'),
          message: tr('以下内容按规格 §12 未打包（对方安装后需重新配置）：{0}', report.secretFilesWithheld.join(tr('、'))),
        })
      }
      // Links never ride in a pack (machine paths are meaningless on another
      // machine); version-managed ones rebuild on install, so this is an
      // info line, not a warning — but the count belongs to the user.
      if (report.linksSkipped.length > 0) {
        toast({
          kind: 'info',
          title: tr('未打包 {0} 个文件系统链接', report.linksSkipped.length),
          message: tr('整合包只携带文件本体；受管的依赖链接会在对方安装时自动重建。'),
        })
      }
      toast({
        kind: 'success',
        title: tr('整合包已导出'),
        message:
          tr('{0} 个插件（内置 {1}）', report.pluginCount, report.embeddedCount) +
          (report.sessionsIncluded ? ' ' + tr('· 含历史对话') : '') +
          (report.credentialNames.length ? ' ' + tr('· 已排除 {0} 项已识别的凭据变量', report.credentialNames.length) : '') +
          (report.embeddedCount || report.sessionsIncluded ? ' ' + tr('· 分享前请自行核对包内内容') : ''),
      })
      navigate({ name: 'instance', id })
    } catch (e) {
      const msg = parseThrownError(e).message
      if (msg === 'cancelled') {
        toast({ kind: 'info', title: tr('已取消导出') })
      } else {
        setError(msg)
        toast({ kind: 'error', title: tr('导出失败'), message: msg })
      }
    } finally {
      exportStarting.current = false
      exportController.current = null
      setWorking(false)
    }
  }

  const toggleEmbed = (rid: string) => {
    setEmbed((prev) => {
      const next = new Set(prev)
      next.has(rid) ? next.delete(rid) : next.add(rid)
      return next
    })
  }

  return (
    <PageShell
      title={tr('导出整合包')}
      subtitle={tr('生成 .phlpack，包含环境配置和插件清单。内置插件文件与历史对话均默认不包含。')}
      actions={
        <Button variant="ghost" onClick={() => push({ name: 'instance', id })}>
          <ArrowLeft size={13} />
          {tr('返回')}
        </Button>
      }
    >
      {!isDesktop ? (
        <EmptyState
          icon={<Download size={20} />}
          title={tr('桌面端功能')}
          description={tr('导出整合包需要桌面版 PHL 读取实例目录。浏览器模式（npm run dev）下此流程不可用。')}
        />
      ) : error && !plan ? (
        <Card tone="danger" className="p-4 text-sm text-ink">{tr('无法生成导出预览：')}{error}</Card>
      ) : !plan ? (
        <Skeleton className="h-[220px]" />
      ) : (
        <div className="flex flex-col gap-3">
          <SectionCard title={plan.name} description={`DSH ${plan.versionId} · ${plan.runtimeId} · Profile ${plan.profile}`}>
            {plan.warnings.length > 0 && (
              <ul className="mb-2 flex flex-col gap-1 text-xs text-ink-muted">
                {plan.warnings.map((w, i) => (
                  <li key={i} className="flex items-start gap-1.5">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0 text-warn" />
                    {w}
                  </li>
                ))}
              </ul>
            )}
            <div className="flex items-center gap-2 text-xs text-ink-muted">
              <ShieldCheck size={13} className="text-ok" />
              {tr('自动排除已识别的凭据变量值和符合规则的文件名；不检查插件、对话或配置正文。')}
            </div>
          </SectionCard>

          <SectionCard title={tr('插件')} description={tr('勾选才会内置插件文件；可重新下载的插件不勾选时只记录来源。')}>
            <div className="flex flex-col gap-1.5">
              {plan.plugins.length === 0 && <p className="text-sm text-ink-faint">{tr('该实例还没有插件。')}</p>}
              {plan.plugins.map((p) => (
                <label key={p.registryId || p.pluginId} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={embed.has(p.registryId)}
                    disabled={working || !p.registryId.trim()}
                    onChange={() => toggleEmbed(p.registryId)}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    <span className="text-ink">{p.pluginId}</span>
                    <span className="ml-2 text-xs text-ink-faint">v{p.version}</span>
                  </span>
                  {p.registryAvailable ? (
                    <Badge tone="neutral">{tr('可远程下载')}</Badge>
                  ) : (
                    <Badge tone="warn">{tr('建议内置')}</Badge>
                  )}
                  {p.licenseUnknown && <Badge tone="warn">{tr('许可未知')}</Badge>}
                </label>
              ))}
            </div>
            {missingEmbeds.length > 0 && (
              <p className="mt-2 text-xs text-warn" role="status">
                {tr('无法重新下载的插件必须明确选择内置才能导出此实例：')}
                {missingEmbeds.map((p) => p.pluginId).join(tr('、'))}{tr('。 如不宜分享文件，或插件没有可用标识，请返回，勿导出此实例。')}
              </p>
            )}
          </SectionCard>

          <SectionCard title={tr('历史对话')} description={tr('该实例有 {0} 条历史对话。默认不包含。', plan.sessionCount)}>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={includeSessions}
                disabled={working || plan.sessionCount === 0}
                onChange={() => setIncludeSessions((v) => !v)}
              />
              {tr('包含历史对话（勾选后将二次确认隐私风险）')}
            </label>
          </SectionCard>

          {working && (
            <Card className="p-4">
              <p className="mb-2 text-sm text-ink">{tr('正在打包…')}</p>
              <ProgressBar value={progress} active />
            </Card>
          )}

          <div className="flex justify-end">
            {working && (
              <Button variant="secondary" onClick={() => exportController.current?.abort()}>
                {tr('取消导出')}
              </Button>
            )}
            <Button variant="primary" disabled={working || missingEmbeds.length > 0} onClick={() => void startExport()}>
              {working ? <Spinner size={13} /> : <Check size={13} />}
              {tr('导出为 .phlpack')}
            </Button>
          </div>
        </div>
      )}
    </PageShell>
  )
}
