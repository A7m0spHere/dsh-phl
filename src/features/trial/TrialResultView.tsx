import { reportText } from '@/i18n/reports'
import { tr } from '@/i18n'
import { ArrowRight } from 'lucide-react'
import { Badge, Notice } from '@/components/ui'
import type { TrialOutcome, TrialUpgradeReport } from '@/lib/desktop'
import { type TrialChangeSummary } from './trialNarrative'

const READINESS_LABEL: Record<string, string> = {
  get needsDependencies() { return tr('存在无法解析的依赖，副本标记为待补依赖') },
  get needsCredentials() { return tr('副本未绑定凭据，启动前需要配置 API') },
  get readyToLaunch() { return tr('副本资源齐备，可以启动') },
}

/** Issue #8 — the report's overall verdict, stated without overclaiming. */
const OVERALL_LABEL: Record<string, string> = {
  get pass() { return tr('启动端口与登录地址已确认') },
  get partial() { return tr('部分验证') },
  get fail() { return tr('发现疑似错误') },
  get unverified() { return tr('未验证') },
}

export interface TrialResultViewProps {
  outcome: TrialOutcome
  summary: TrialChangeSummary
  report: TrialUpgradeReport | null
  reportError: string | null
}

/**
 * Step 3 of the trial-upgrade wizard (#23): summarizes what changed between
 * source and copy and reports only observed DSH startup events.
 */
export function TrialResultView({
  outcome,
  summary,
  report,
  reportError,
}: TrialResultViewProps) {
  const hasIssues =
    (report?.linkFailures.length ?? 0) > 0 ||
    (report?.mismatchedPackages.length ?? 0) > 0 ||
    (report?.errorLines.length ?? 0) > 0

  return (
    <div className="space-y-3">
      <Notice tone="info">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{tr('副本已创建：「')}{outcome.record.name}{tr('」')}</span>
          <Badge tone={outcome.readiness === 'readyToLaunch' ? 'ok' : 'warn'}>
            {READINESS_LABEL[outcome.readiness] ?? outcome.readiness}
          </Badge>
        </div>
      </Notice>

      {/* ---- 环境变化与隔离摘要 ---- */}
      <div className="space-y-2 rounded-lg bg-surface-sunken/60 p-3 ring-1 ring-inset ring-line">
        <div className="text-xs font-medium text-ink">{tr('环境变化摘要')}</div>
        <div className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
          <div className="space-y-0.5">
            <div className="text-xs text-ink-faint">{tr('DSH 版本')}</div>
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs text-ink">
              <span>{summary.dshFrom}</span>
              <ArrowRight size={11} className="text-ink-faint" />
              <span className="font-medium">{summary.dshTo}</span>
              <Badge tone={summary.dshChanged ? 'accent' : 'neutral'}>
                {summary.dshChanged ? tr('已切换') : tr('不变')}
              </Badge>
            </div>
          </div>

          <div className="space-y-0.5">
            <div className="text-xs text-ink-faint">Node Runtime</div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink">
              <span>{summary.runtimeFrom}</span>
              <ArrowRight size={11} className="text-ink-faint" />
              <span className="font-medium">{summary.runtimeTo}</span>
              <Badge tone={summary.runtimeChanged ? 'accent' : 'neutral'}>
                {summary.runtimeChanged ? tr('已切换') : tr('不变')}
              </Badge>
            </div>
          </div>

          <div className="space-y-0.5">
            <div className="text-xs text-ink-faint">{tr('配置与 API 来源')}</div>
            <div className="text-xs text-ink-muted">{summary.apiSource}</div>
          </div>

          <div className="space-y-0.5">
            <div className="text-xs text-ink-faint">{tr('复制范围与工作目录')}</div>
            <div className="text-xs text-ink-muted">
              {summary.scopeLabel} · {summary.workspaceLabel}
            </div>
          </div>
        </div>

        <ul className="space-y-1 border-t border-line pt-2 text-xs text-ink-muted">
          <li>{tr('内部链接重定向')} {outcome.linkRedirects} {tr('个，已验证指向新版本。')}</li>
          {outcome.sessionsImported > 0 && <li>{tr('已携带')} {outcome.sessionsImported} {tr('个会话。')}</li>}
          {outcome.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
          <li className="text-ink-faint">
            {tr('副本的 DSH_HOME 与原实例隔离。试跑不合适可以删除副本，原实例的版本、配置、会话和插件不需要回滚。')}
          </li>
          {summary.workspaceWarning && <li className="text-warn">{summary.workspaceWarning}</li>}
        </ul>
      </div>

      {(outcome.linkFailures.length > 0 || outcome.mismatchedPackages?.length > 0) && (
        <div className="space-y-2 rounded-lg bg-surface p-3 ring-1 ring-inset ring-line">
          {outcome.linkFailures.length > 0 && (
            <div className="text-xs text-warn">
              {outcome.linkFailures.length} {tr('个内部链接在新版本下无法解析（副本标记为待补依赖）：')}
              <ul className="mt-1 list-disc pl-4">
                {outcome.linkFailures.slice(0, 4).map((f) => (
                  <li key={f} className="break-all">{f}</li>
                ))}
                {outcome.linkFailures.length > 4 && <li>{tr('……等')} {outcome.linkFailures.length} {tr('项')}</li>}
              </ul>
            </div>
          )}

          {outcome.mismatchedPackages?.length > 0 && (
            <div className="text-xs text-warn">
              {outcome.mismatchedPackages.length} {tr('个 profile 内实体插件与目标版本不一致（已在副本内替换或保留，启动报错时按指引重装）：')}
              <ul className="mt-1 list-disc pl-4">
                {outcome.mismatchedPackages.slice(0, 4).map((m) => (
                  <li key={m} className="break-all">{m}</li>
                ))}
                {outcome.mismatchedPackages.length > 4 && (
                  <li>{tr('……等')} {outcome.mismatchedPackages.length} {tr('项')}</li>
                )}
              </ul>
            </div>
          )}
        </div>
      )}

      {!report && !reportError && (
        <div className="rounded-lg bg-surface-sunken/40 px-3 py-2.5 text-xs text-ink-muted ring-1 ring-inset ring-line">
          {tr('启动副本后可生成升级报告，查看 WebUI 就绪情况和启动记录。')}
        </div>
      )}

      {(report || reportError) && (
        <div className="space-y-2 rounded-lg bg-surface p-3 ring-1 ring-inset ring-line">
          {reportError && <Notice tone="warn">{reportError}</Notice>}
          {report && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-ink">{tr('升级验证报告')}</span>
                <Badge
                  tone={
                    report.overall === 'pass'
                      ? 'ok'
                      : report.overall === 'fail'
                        ? 'danger'
                        : 'warn'
                  }
                >
                  {OVERALL_LABEL[report.overall] ?? report.overall}
                </Badge>
                <span className="text-xs text-ink-faint">
                  {tr('目标 dsh-')}{report.targetVersion} · {report.generatedAt}
                </span>
              </div>

              <div className="space-y-2 text-xs text-ink-muted">
                {/* 已确认 */}
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    <Badge tone="ok">{tr('已确认')}</Badge>
                    <span className="text-ink-faint">{tr('本次流程已取得直接证据的项')}</span>
                  </div>
                  <ul className="list-disc pl-5">
                    {report.webui === 'pass' && (
                      <li>
                        {tr('WebUI：')}{reportText(report.webuiDetail)}{tr('（')}{reportText(report.exitNote)}{tr('）')}
                      </li>
                    )}
                    {report.sessions && <li>{tr('会话：已核对')} {report.sessions.count} {tr('个可读会话。')}</li>}
                    <li>{report.sourceNote}</li>
                  </ul>
                </div>

                {report.skippedPlugins.length > 0 && (
                  <details className="rounded-md bg-surface-sunken px-3 py-2">
                    <summary className="cursor-pointer text-ink">
                      {tr('DSH 本次已跳过')} {report.skippedPlugins.length} {tr('个插件条目 · 查看详情')}
                    </summary>
                    <p className="mt-2">{tr('已确认的是 DSH 本次停用或跳过，不代表整个环境不兼容。PHL 未修改插件开关。')}</p>
                    <ul className="mt-1 max-h-40 list-disc space-y-1 overflow-auto pl-4">
                      {report.skippedPlugins.map((line, i) => (
                        <li className="break-all font-mono text-2xs" key={i}>{line}</li>
                      ))}
                    </ul>
                  </details>
                )}
                {hasIssues && (
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <Badge tone="danger">{tr('需要检查')}</Badge>
                      <span className="text-ink-faint">{tr('需要排查或回退的风险信号')}</span>
                    </div>
                    <ul className="list-disc pl-5 text-warn">
                      {report.linkFailures.length > 0 && (
                        <li>{tr('提交时')} {report.linkFailures.length} {tr('个内部链接未能重定向（副本标记待补依赖）。')}</li>
                      )}
                      {report.mismatchedPackages.length > 0 && (
                        <li>{tr('提交时')} {report.mismatchedPackages.length} {tr('个包与目标版本不一致。')}</li>
                      )}
                      {report.errorLines.length > 0 && (
                        <li>
                          {tr('启动时发现')} {report.errorLines.length}{' '}
                          {tr('条疑似错误（需人工判读，token 已脱敏）：')}
                          <ul className="mt-1 list-disc pl-4">
                            {report.errorLines.slice(0, 4).map((line, i) => (
                              <li key={i} className="break-all font-mono text-2xs">{line}</li>
                            ))}
                            {report.errorLines.length > 4 && (
                              <li>{tr('……等')} {report.errorLines.length} {tr('行')}</li>
                            )}
                          </ul>
                        </li>
                      )}
                    </ul>
                  </div>
                )}

                {/* 未知 / 未验证 */}
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    <Badge tone="warn">{tr('未知 / 未验证')}</Badge>
                    <span className="text-ink-faint">{tr('PHL 不做猜测，请人工确认')}</span>
                  </div>
                  <ul className="list-disc pl-5">
                    {report.webui !== 'pass' && (
                      <li>
                        {tr('WebUI：')}{reportText(report.webuiDetail)}{tr('（')}{reportText(report.exitNote)}{tr('）')}
                      </li>
                    )}
                    {report.sessions && report.sessions.unreadable.length > 0 && (
                      <li>{tr('另有')} {report.sessions.unreadable.length} {tr('个会话不可读（未计入数量）。')}</li>
                    )}
                    <li>{tr('模型可用性、真实对话与插件实际任务运行未被自动验证。')}</li>
                  </ul>
                </div>

                {report.reportPath && (
                  <p className="break-all text-ink-faint">{tr('报告已保存：')}{report.reportPath}</p>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
