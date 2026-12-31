import { reportText } from '@/i18n/reports'
import { tr } from '@/i18n'
import { parseThrownError } from '@/lib/errorCodes'
import { categoryLabel, repairActionLabel } from '@/lib/healthCategories'
import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, RefreshCw, ShieldCheck, Wrench, XCircle } from 'lucide-react'
import {
  repairInstance,
  verifyInstance,
  type RemoteVerifyCheck,
  type RemoteVerifyResult,
} from '@/lib/desktop'
import { Badge, Button, SectionCard, Skeleton } from '@/components/ui'
import { cn } from '@/lib/cn'
import { useUIStore } from '@/stores'

/**
 * 环境健康（T-101/T-103）：对实例执行一次只读的结构化体检，把 manifest、
 * DSH、配置、API、启动条件逐项展示出来。报告由 Rust 生成，这里只负责呈现
 * 与重新检查 —— 修复动作（repairAction）目前仅作标记，Repair 流程落地后
 * 才会在此出现按钮。
 */

const OVERALL_TONE = {
  healthy: { tone: 'ok' as const, get label() { return tr('健康') } },
  degraded: { tone: 'warn' as const, get label() { return tr('降级') } },
  broken: { tone: 'danger' as const, get label() { return tr('异常') } },
} as const

function StatusIcon({ check }: { check: RemoteVerifyCheck }) {
  const cls = 'h-[14px] w-[14px] shrink-0'
  if (check.status === 'pass') return <CheckCircle2 className={cn(cls, 'text-ok')} />
  if (check.status === 'warn') return <AlertTriangle className={cn(cls, 'text-warn')} />
  return <XCircle className={cn(cls, 'text-danger')} />
}

/** 缺失的版本 / Runtime 要通过各自页面的安装流程补齐（T-204 的下载一半）；
 *  损坏的整合包导入记录无法在本地重建，只能重新导入原包（R4-01）。 */
const NAV_ROUTES: Record<
  string,
  { label: string; route: 'versions' | 'runtimes' | 'installPack' }
> = {
  'install-version': { get label() { return tr('去安装版本') }, route: 'versions' },
  'install-runtime': { get label() { return tr('去安装 Runtime') }, route: 'runtimes' },
  'reimport-pack': { get label() { return tr('重新导入整合包') }, route: 'installPack' },
}

export function EnvironmentHealthCard({ instanceId }: { instanceId: string }) {
  const navigate = useUIStore((s) => s.navigate)
  const [report, setReport] = useState<RemoteVerifyResult | null>(null)
  const [running, setRunning] = useState(false)
  const [repairing, setRepairing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [repairNote, setRepairNote] = useState<string | null>(null)

  const run = useCallback(async () => {
    setRunning(true)
    setError(null)
    try {
      const result = await verifyInstance(instanceId)
      setReport(result)
    } catch (err) {
      setError(parseThrownError(err).message)
    } finally {
      setRunning(false)
    }
  }, [instanceId])

  useEffect(() => {
    setReport(null)
    setRepairNote(null)
    void run()
  }, [run])

  /**
   * 修复可修复问题：本地可推导的修复直接执行（重建 workspace、清理残留），
   * 需要下载的动作提示用户走安装流程；结束后立刻重新体检，让徽章说真话。
   */
  const repair = useCallback(async () => {
    if (!report) return
    const actions = [...new Set(report.checks.filter((c) => c.repairable).map((c) => c.repairAction ?? ''))]
      .filter((a) => a !== '')
      .concat(report.checks.some((c) => c.repairable && !c.repairAction) ? ['cleanup-txn'] : [])
    if (actions.length === 0) return
    setRepairing(true)
    setRepairNote(null)
    try {
      const outcome = await repairInstance(instanceId, actions)
      const parts: string[] = []
      if (outcome.applied.length > 0)
        parts.push(tr('已修复：{0}', outcome.applied.map(repairActionLabel).join(tr('、'))))
      if (outcome.requiresUser.length > 0)
        parts.push(
          tr('需要重新安装（请在版本/Runtime 页操作）：{0}', outcome.requiresUser.map(repairActionLabel).join(tr('、'))),
        )
      setRepairNote(parts.join(tr('；')) || tr('没有可执行的修复动作'))
      await run()
    } catch (err) {
      setRepairNote(parseThrownError(err).message)
    } finally {
      setRepairing(false)
    }
  }, [report, instanceId, run])

  const repairable = report?.checks.some((c) => c.repairable) ?? false
  const overall = report ? OVERALL_TONE[report.overall as keyof typeof OVERALL_TONE] : null

  return (
    <SectionCard
      title={tr('环境健康')}
      icon={<ShieldCheck size={14} />}
      description={report ? tr('{0} 项检查', report.checks.length) : tr('检查中…')}
      collapsible
      defaultOpen={report?.overall !== 'healthy'}
      extra={
        <>
          {overall && report && <Badge tone={overall.tone}>{overall.label}</Badge>}
          {repairable && (
            <Button size="xs" variant="secondary" onClick={() => void repair()} disabled={repairing || running}>
              <Wrench size={12} />
              {tr('修复可修复问题')}
            </Button>
          )}
          <Button size="xs" variant="ghost" onClick={() => void run()} disabled={running || repairing}>
            <RefreshCw size={12} className={cn(running && 'animate-spin')} />
            {tr('重新检查')}
          </Button>
        </>
      }
    >
      {error && (
        <p className="px-3 py-3 text-sm text-danger">{tr('检查失败：')}{error}</p>
      )}
      {repairNote && (
        <p className="border-b border-line/60 px-3 py-2 text-sm text-ink-muted">{repairNote}</p>
      )}
      {!error && !report && (
        // Rows-in-the-making, not a sentence: a text flash settles into the
        // same rhythm the finished list has, so the result doesn't jump.
        <ul aria-hidden>
          {[0, 1, 2, 3].map((i) => (
            <li key={i} className="flex items-center gap-2.5 px-3 py-[9px]">
              <Skeleton className="h-[14px] w-[14px] shrink-0 rounded-full" />
              <Skeleton className="h-[13px] flex-1" />
              <Skeleton className="h-[11px] w-12 shrink-0" />
            </li>
          ))}
        </ul>
      )}
      {report && (
        <ul>
          {report.checks.map((check) => (
            <li
              key={check.id}
              className="flex items-start gap-2.5 px-3 py-[7px] transition-colors hover:bg-surface-hover/60"
            >
              <span className="mt-[3px]">
                <StatusIcon check={check} />
              </span>
              <span className="min-w-0 flex-1">
                <span
                  className={cn(
                    'block text-base leading-snug',
                    check.status === 'fail' ? 'text-danger' : check.status === 'warn' ? 'text-warn' : 'text-ink',
                  )}
                >
                  {reportText(check.message)}
                </span>
                {check.repairable && (
                  <span className="mt-0.5 flex items-center gap-2 text-sm text-ink-faint">
                    <span>
                      {tr('可修复')}
                      {check.repairAction && NAV_ROUTES[check.repairAction] ? tr('：需要重新安装') : ''}
                    </span>
                    {check.repairAction && NAV_ROUTES[check.repairAction] && (
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => navigate({ name: NAV_ROUTES[check.repairAction!].route })}
                      >
                        {NAV_ROUTES[check.repairAction!].label}
                      </Button>
                    )}
                  </span>
                )}
              </span>
              <span className="shrink-0 text-sm text-ink-faint">{categoryLabel(check.category)}</span>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  )
}
