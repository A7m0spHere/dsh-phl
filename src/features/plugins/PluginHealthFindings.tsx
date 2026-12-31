import { reportText } from '@/i18n/reports'
import { tr } from '@/i18n'
import type { PluginHealthReport } from '@/lib/desktop'
import { Badge, Button } from '@/components/ui'
import { useUIStore } from '@/stores'
import { isPluginRepairAction, PLUGIN_HEALTH_LABELS, PLUGIN_REPAIR_LABELS, type PluginRepairAction } from './health'

const SEVERITY_TONES = { info: 'neutral', warning: 'warn', error: 'danger' } as const
const FINDING_LABELS: Readonly<Record<string, string>> = PLUGIN_HEALTH_LABELS
const REPAIR_DETAILS: Record<PluginRepairAction, string> = {
  get 'recover-transaction'() { return tr('按安装事务记录恢复插件文件与登记。完成后会重新检查。') },
  get 'disable-conflicts'() { return tr('停用体检发现的已知冲突组合。之后可在插件页重新启用。') },
}

export function PluginHealthFindings({ report, busy, live, onRepair }: {
  report: PluginHealthReport
  busy: boolean
  live: boolean
  onRepair?: (action: PluginRepairAction) => void
}) {
  const confirm = useUIStore((s) => s.confirm)

  const repair = async (action: PluginRepairAction) => {
    const label = PLUGIN_REPAIR_LABELS[action]
    if (await confirm({ title: label, message: REPAIR_DETAILS[action], confirmLabel: label })) onRepair?.(action)
  }

  return (
    <div className="space-y-2">
      {report.findings.length === 0 ? (
        <p className="text-sm text-ink-muted">{tr('插件登记、安装记录和事务检查未发现问题。插件能否实际加载仍需启动验证。')}</p>
      ) : (
        <ul className="space-y-2">
          {report.findings.map((finding, index) => {
            const action = finding.action
            return (
              <li key={`${finding.kind}-${finding.plugin}-${index}`} className="rounded-lg bg-surface-sunken/60 p-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={SEVERITY_TONES[finding.severity] ?? 'neutral'}>
                    {Object.hasOwn(FINDING_LABELS, finding.kind) ? FINDING_LABELS[finding.kind] : tr('未分类发现')}
                  </Badge>
                  {finding.plugin !== '-' && <span className="break-all text-sm text-ink">{finding.plugin}</span>}
                </div>
                <p className="mt-1 break-words text-sm text-ink-muted">{reportText(finding.evidence)}</p>
                <p className="break-words text-sm text-ink-faint">{reportText(finding.impact)}</p>
                <p className="break-words text-sm text-ink-faint">{reportText(finding.suggestion)}</p>
                {report.managed && finding.repairable && isPluginRepairAction(action) && onRepair && (
                  <Button className="mt-1.5" size="sm" variant="secondary" disabled={busy || live} onClick={() => void repair(action)}>
                    {PLUGIN_REPAIR_LABELS[action]}
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {!report.managed && <p className="text-sm text-ink-faint">{tr('原地接入实例仅提供只读检查。')}</p>}
      {report.managed && live && report.findings.some((finding) => finding.repairable) && (
        <p className="text-sm text-ink-faint">{tr('停止实例后可执行插件修复。')}</p>
      )}
    </div>
  )
}
