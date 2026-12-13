import { ArrowRight } from 'lucide-react'
import { Badge, Notice } from '@/components/ui'
import type { TrialOutcome, TrialPreview, TrialUpgradeReport } from '@/lib/desktop'
import { classifyPluginCompat, type TrialChangeSummary } from './trialNarrative'

const READINESS_LABEL: Record<string, string> = {
  needsDependencies: '存在无法解析的依赖，副本标记为待补依赖',
  needsCredentials: '副本未绑定凭据，启动前需要配置 API',
  readyToLaunch: '副本资源齐备，可以启动',
}

/** Issue #8 — the report's overall verdict, stated without overclaiming. */
const OVERALL_LABEL: Record<string, string> = {
  pass: '通过（启动与 WebUI）',
  partial: '部分验证',
  fail: '发现疑似错误',
  unverified: '未验证',
}

export interface TrialResultViewProps {
  outcome: TrialOutcome
  preview: TrialPreview | null
  summary: TrialChangeSummary
  report: TrialUpgradeReport | null
  reportError: string | null
}

/**
 * Step 3 of the trial-upgrade wizard (#23): summarizes what changed between
 * source and copy (DSH, Runtime, API/config source, scope), groups plugin
 * compatibility into explicit 已确认 / 未知 / 不兼容 buckets, and renders the
 * evidence-based upgrade report without overclaiming runtime verification.
 */
export function TrialResultView({
  outcome,
  preview,
  summary,
  report,
  reportError,
}: TrialResultViewProps) {
  const compatItems = report?.plugins ?? preview?.pluginCompat ?? []
  const buckets = classifyPluginCompat(compatItems)
  const hasIncompatibleOrIssues =
    buckets.incompatible.length > 0 ||
    (report?.linkFailures.length ?? 0) > 0 ||
    (report?.mismatchedPackages.length ?? 0) > 0 ||
    (report?.errorLines.length ?? 0) > 0

  return (
    <div className="space-y-3">
      <Notice tone="info">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">副本已创建：「{outcome.record.name}」</span>
          <Badge tone={outcome.readiness === 'readyToLaunch' ? 'ok' : 'warn'}>
            {READINESS_LABEL[outcome.readiness] ?? outcome.readiness}
          </Badge>
        </div>
      </Notice>

      {/* ---- 环境变化与隔离摘要 ---- */}
      <div className="space-y-2 rounded-lg bg-surface-sunken/60 p-3 ring-1 ring-inset ring-line">
        <div className="text-xs font-medium text-ink">环境变化摘要</div>
        <div className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
          <div className="space-y-0.5">
            <div className="text-xs text-ink-faint">DSH 版本</div>
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs text-ink">
              <span>{summary.dshFrom}</span>
              <ArrowRight size={11} className="text-ink-faint" />
              <span className="font-medium">{summary.dshTo}</span>
              <Badge tone={summary.dshChanged ? 'accent' : 'neutral'}>
                {summary.dshChanged ? '已切换' : '不变'}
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
                {summary.runtimeChanged ? '已切换' : '不变'}
              </Badge>
            </div>
          </div>

          <div className="space-y-0.5">
            <div className="text-xs text-ink-faint">配置与 API 来源</div>
            <div className="text-xs text-ink-muted">{summary.apiSource}</div>
          </div>

          <div className="space-y-0.5">
            <div className="text-xs text-ink-faint">复制范围与工作目录</div>
            <div className="text-xs text-ink-muted">
              {summary.scopeLabel} · {summary.workspaceLabel}
            </div>
          </div>
        </div>

        <ul className="space-y-1 border-t border-line pt-2 text-xs text-ink-muted">
          <li>内部链接重定向 {outcome.linkRedirects} 个，已验证指向新版本。</li>
          {outcome.sessionsImported > 0 && <li>已携带 {outcome.sessionsImported} 个会话。</li>}
          {outcome.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
          <li className="text-ink-faint">
            原实例未被修改；若试跑结果不理想，可随时删除此副本，源环境不受任何影响。
          </li>
        </ul>
      </div>

      {/* ---- 插件兼容性：已确认 / 未知 / 不兼容 ---- */}
      <div className="space-y-2 rounded-lg bg-surface p-3 ring-1 ring-inset ring-line">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-ink">插件兼容性（对目标版本）</span>
          <Badge tone="ok">已确认 {buckets.confirmed.length}</Badge>
          <Badge tone="warn">未知 {buckets.unknown.length}</Badge>
          <Badge tone={buckets.incompatible.length > 0 ? 'danger' : 'neutral'}>
            不兼容 {buckets.incompatible.length}
          </Badge>
        </div>

        {compatItems.length === 0 ? (
          <p className="text-xs text-ink-faint">源实例当前未检测到已安装插件。</p>
        ) : (
          <div className="space-y-1.5 text-xs text-ink-muted">
            {buckets.incompatible.length > 0 && (
              <div className="rounded-md bg-danger/5 p-2 text-danger ring-1 ring-inset ring-danger/20">
                <div className="font-medium">不兼容（{buckets.incompatible.length}）：</div>
                <ul className="mt-1 list-disc pl-4">
                  {buckets.incompatible.slice(0, 5).map((p) => (
                    <li key={p.registryId} className="break-all">
                      {p.registryId} · {p.engineRange ?? '未声明'} — {p.reason}
                    </li>
                  ))}
                  {buckets.incompatible.length > 5 && <li>……等 {buckets.incompatible.length} 项</li>}
                </ul>
              </div>
            )}

            {buckets.confirmed.length > 0 && (
              <div>
                <span className="font-medium text-ok">已确认兼容：</span>
                {buckets.confirmed
                  .slice(0, 4)
                  .map((p) => `${p.registryId}${p.engineRange ? ` (${p.engineRange})` : ''}`)
                  .join('、')}
                {buckets.confirmed.length > 4 && ` 等 ${buckets.confirmed.length} 个`}
              </div>
            )}

            {buckets.unknown.length > 0 && (
              <div>
                <span className="font-medium text-warn">未知（未声明或无法解析 engines.dsh）：</span>
                {buckets.unknown
                  .slice(0, 4)
                  .map((p) => p.registryId)
                  .join('、')}
                {buckets.unknown.length > 4 && ` 等 ${buckets.unknown.length} 个`}
                ；需启动副本实测。
              </div>
            )}
          </div>
        )}

        {outcome.linkFailures.length > 0 && (
          <div className="text-xs text-warn">
            {outcome.linkFailures.length} 个内部链接在新版本下无法解析（副本标记为待补依赖）：
            <ul className="mt-1 list-disc pl-4">
              {outcome.linkFailures.slice(0, 4).map((f) => (
                <li key={f} className="break-all">{f}</li>
              ))}
              {outcome.linkFailures.length > 4 && <li>……等 {outcome.linkFailures.length} 项</li>}
            </ul>
          </div>
        )}

        {outcome.mismatchedPackages?.length > 0 && (
          <div className="text-xs text-warn">
            {outcome.mismatchedPackages.length} 个 profile 内实体插件与目标版本不一致（已在副本内替换或保留，启动报错时按指引重装）：
            <ul className="mt-1 list-disc pl-4">
              {outcome.mismatchedPackages.slice(0, 4).map((m) => (
                <li key={m} className="break-all">{m}</li>
              ))}
              {outcome.mismatchedPackages.length > 4 && (
                <li>……等 {outcome.mismatchedPackages.length} 项</li>
              )}
            </ul>
          </div>
        )}
      </div>

      {/* ---- 升级验证报告（已确认 / 未知 / 不兼容） ---- */}
      {!report && !reportError && (
        <div className="rounded-lg bg-surface-sunken/40 px-3 py-2.5 text-xs text-ink-muted ring-1 ring-inset ring-line">
          下一步：点击下方「启动副本」实测 WebUI 与插件加载，再点击「生成升级报告」汇总已确认 / 未知 / 不兼容证据；也可先点击「比较环境」逐项对照差异。
        </div>
      )}

      {(report || reportError) && (
        <div className="space-y-2 rounded-lg bg-surface p-3 ring-1 ring-inset ring-line">
          {reportError && <Notice tone="warn">报告生成失败：{reportError}</Notice>}
          {report && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-ink">升级验证报告</span>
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
                  目标 dsh-{report.targetVersion} · {report.generatedAt}
                </span>
              </div>

              <div className="space-y-2 text-xs text-ink-muted">
                {/* 已确认 */}
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    <Badge tone="ok">已确认</Badge>
                    <span className="text-ink-faint">本次流程已取得直接证据的项</span>
                  </div>
                  <ul className="list-disc pl-5">
                    {report.webui === 'pass' && (
                      <li>
                        WebUI：{report.webuiDetail}（{report.exitNote}）
                      </li>
                    )}
                    {report.sessions && <li>会话：已核对 {report.sessions.count} 个可读会话。</li>}
                    <li>{report.sourceNote}</li>
                  </ul>
                </div>

                {/* 不兼容 / 疑似错误 */}
                {hasIncompatibleOrIssues && (
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <Badge tone="danger">不兼容 / 疑似错误</Badge>
                      <span className="text-ink-faint">需要排查或回退的风险信号</span>
                    </div>
                    <ul className="list-disc pl-5 text-warn">
                      {buckets.incompatible.length > 0 && (
                        <li>{buckets.incompatible.length} 个插件声明与目标版本不兼容（见上方插件兼容性列表）。</li>
                      )}
                      {report.linkFailures.length > 0 && (
                        <li>提交时 {report.linkFailures.length} 个内部链接未能重定向（副本标记待补依赖）。</li>
                      )}
                      {report.mismatchedPackages.length > 0 && (
                        <li>提交时 {report.mismatchedPackages.length} 个包与目标版本不一致。</li>
                      )}
                      {report.errorLines.length > 0 && (
                        <li>
                          启动日志中 {report.errorLines.length}{' '}
                          行疑似错误（启发式摘录，需人工判读，token 已脱敏）：
                          <ul className="mt-1 list-disc pl-4">
                            {report.errorLines.slice(0, 4).map((line, i) => (
                              <li key={i} className="break-all font-mono text-2xs">{line}</li>
                            ))}
                            {report.errorLines.length > 4 && (
                              <li>……等 {report.errorLines.length} 行</li>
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
                    <Badge tone="warn">未知 / 未验证</Badge>
                    <span className="text-ink-faint">PHL 不做猜测，请人工确认</span>
                  </div>
                  <ul className="list-disc pl-5">
                    {report.webui !== 'pass' && (
                      <li>
                        WebUI：{report.webuiDetail}（{report.exitNote}）
                      </li>
                    )}
                    {buckets.unknown.length > 0 && (
                      <li>{buckets.unknown.length} 个插件未声明或无法解析 engines.dsh 兼容范围。</li>
                    )}
                    {report.sessions && report.sessions.unreadable.length > 0 && (
                      <li>另有 {report.sessions.unreadable.length} 个会话不可读（未计入数量）。</li>
                    )}
                    <li>模型可用性、真实对话与插件实际任务运行未被自动验证。</li>
                  </ul>
                </div>

                {report.reportPath && (
                  <p className="break-all text-ink-faint">报告已保存：{report.reportPath}</p>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
