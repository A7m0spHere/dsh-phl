import { tr } from '@/i18n'
import { useCallback, useEffect, useState } from 'react'
import { FileDown } from 'lucide-react'
import { Badge, Button, SectionCard } from '@/components/ui'
import { useUIStore } from '@/stores'
import { formatDateTime } from '@/lib/format'
import { parseThrownError } from '@/lib/errorCodes'
import { chooseDirectory } from '@/lib/desktop'
import { exportOperationReport, listOperations, type OperationSummary } from '@/lib/desktopOperations'

const STATUS_BADGE: Record<OperationSummary['status'], { tone: 'ok' | 'warn' | 'danger' | 'neutral'; label: string }> = {
  committed: { tone: 'ok', get label() { return tr('已完成') } },
  failed: { tone: 'danger', get label() { return tr('失败') } },
  cancelled: { tone: 'neutral', get label() { return tr('已取消') } },
  interrupted: { tone: 'warn', get label() { return tr('中断（应用退出）') } },
  running: { tone: 'warn', get label() { return tr('进行中') } },
}

const KIND_LABEL: Record<string, string> = {
  get 'trial-create'() { return tr('复制并试用新版') },
  get 'community-pack-install'() { return tr('安装社区整合包') },
  get 'pack-dependencies'() { return tr('安装整合包依赖') },
  get 'launch-verify'() { return tr('启动验证') },
}

/**
 * 最近操作 (R1 · M5): the per-instance slice of the operation journal.
 * Exports a scrubbed JSON + Markdown report through a save dialog; the
 * local launch log itself is never shared verbatim.
 */
export function RecentOperations({ instanceId }: { instanceId: string }) {
  const [operations, setOperations] = useState<OperationSummary[] | null>(null)
  const [exporting, setExporting] = useState<string | null>(null)

  const reload = useCallback(() => {
    listOperations(instanceId, 20)
      .then((rows) => setOperations(rows ?? []))
      .catch(() => setOperations([]))
  }, [instanceId])

  useEffect(() => {
    reload()
    const timer = window.setInterval(reload, 8000)
    return () => window.clearInterval(timer)
  }, [reload])

  const onExport = async (operation: OperationSummary) => {
    setExporting(operation.operationId)
    try {
      const dest = await chooseDirectory()
      if (!dest) return
      const result = await exportOperationReport(operation.operationId, tr('{0}\\phl-操作报告', dest))
      if (!result) return
      useUIStore.getState().toast({
        kind: 'success',
        title: tr('报告已导出'),
        message: result.markdownPath,
        duration: 6000,
      })
    } catch (err) {
      useUIStore.getState().toast({
        kind: 'error',
        title: tr('导出失败'),
        message: parseThrownError(err).message,
      })
    } finally {
      setExporting(null)
    }
  }

  if (!operations?.length) return null
  return (
    <SectionCard
      title={tr('最近操作')}
      collapsible
      defaultOpen={false}
      className="mb-2"
      description={tr('{0} 条 · {1}{2}', operations.length, KIND_LABEL[operations[0].kind] ?? operations[0].kind, STATUS_BADGE[operations[0].status].label)}
    >
      <ul className="flex flex-col gap-1.5">
        {operations.map((op) => {
          const badge = STATUS_BADGE[op.status]
          return (
            <li
              key={op.operationId}
              className="flex items-center gap-2.5 rounded-md bg-surface px-2.5 py-2 ring-1 ring-inset ring-line"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm text-ink">{KIND_LABEL[op.kind] ?? op.kind}</span>
                  <Badge tone={badge.tone}>{badge.label}</Badge>
                </div>
                <p className="mt-0.5 truncate text-xs text-ink-faint">
                  {formatDateTime(op.startedAt)}
                  {op.finishedAt ? ` → ${formatDateTime(op.finishedAt)}` : ''}
                  {op.error ? ` · ${op.error}` : ''}
                </p>
              </div>
              <Button
                size="sm"
                variant="ghost"
                disabled={exporting === op.operationId}
                onClick={() => void onExport(op)}
              >
                <FileDown size={12} />
                {tr('导出报告')}
              </Button>
            </li>
          )
        })}
      </ul>
    </SectionCard>
  )
}
