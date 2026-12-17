import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Workflow } from 'lucide-react'
import { PageShell } from '@/components/layout/Page'
import { PanelGroup, PanelItem, PanelShell } from '@/components/layout/Panel'
import { Button, Card, Checkbox, EmptyState } from '@/components/ui'
import { isDesktop } from '@/lib/desktopCore'
import { useInstanceStore, useUIStore } from '@/stores'
import { runLocalWorkflow, type WorkflowStep } from './localWorkflow'

export function WorkflowPanel() {
  const push = useUIStore((s) => s.push)
  return <PanelShell><PanelGroup title="实例">
    <PanelItem icon={<ArrowLeft size={14} />} label="返回实例" onClick={() => push({ name: 'instances' })} />
    <PanelItem icon={<Workflow size={14} />} label="本地编排" active />
  </PanelGroup></PanelShell>
}

const maxSelection = 8
const stateLabels: Record<string, string> = {
  completed: '完成', failed: '失败', cancelled: '已取消', invalid: '计划无效', disabled: '未启用',
  pending: '等待', running: '运行中', skipped: '依赖未完成', succeeded: '已读取', blocked: '依赖未完成',
}
const eventLabels: Record<string, string> = { started: '开始读取', blocked: '依赖未完成' }
const instanceStateLabels: Record<string, string> = {
  stopped: '已停止', starting: '启动中', running: '运行中', stopping: '停止中', error: '异常', unknown: '状态未知',
}
type Result = Awaited<ReturnType<typeof runLocalWorkflow>>

export function WorkflowPage() {
  const push = useUIStore((s) => s.push)
  const instances = useInstanceStore((s) => s.instances)
  const [enabled, setEnabled] = useState(false)
  const [order, setOrder] = useState<'serial' | 'parallel'>('parallel')
  const [selected, setSelected] = useState<string[]>([])
  const [lastRun, setLastRun] = useState<{ result: Result; labels: Map<string, string> } | null>(null)
  const [busy, setBusy] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState('')
  const runRef = useRef<AbortController | null>(null)

  useEffect(() => () => { runRef.current?.abort(); runRef.current = null }, [])

  const managed = instances.filter((i) => i.managementMode !== 'external')
  const ids = new Set(managed.map((i) => i.id))
  const eligible = selected.filter((id) => ids.has(id))
  const names = new Map(managed.map((i) => [i.id, i.name]))
  const steps: WorkflowStep[] = eligible.map((instanceId, i) => ({
    id: `read-${i + 1}`, kind: 'status', instanceId,
    dependsOn: order === 'serial' && i > 0 ? [`read-${i}`] : [],
  }))
  const validScope = eligible.length > 0 && eligible.length === selected.length
  const result = lastRun?.result

  const start = async () => {
    if (!enabled || !validScope || runRef.current || !isDesktop) return
    const c = new AbortController()
    runRef.current = c
    setBusy(true); setCancelling(false); setError(''); setLastRun(null)
    const plan: WorkflowStep[] = [...steps, { id: 'summary', kind: 'summary', dependsOn: steps.map((s) => s.id) }]
    const labels = new Map(plan.map((step) => [step.id, step.kind === 'status' ? names.get(step.instanceId) ?? '已移除实例' : '汇总状态']))
    try {
      const value = await runLocalWorkflow(plan, new Set(eligible), (id, signal) => {
        const current = useInstanceStore.getState()
        if (signal.aborted || !current.instances.some((i) => i.id === id && i.managementMode !== 'external')) return 'unknown'
        return current.states[id]?.status ?? 'unknown'
      }, { enabled, signal: c.signal })
      if (runRef.current === c) setLastRun({ result: value, labels })
    } catch {
      if (runRef.current === c) setError('本地读取未完成。未修改实例，可以重试。')
    } finally {
      if (runRef.current === c) {
        runRef.current = null
        setBusy(false); setCancelling(false)
      }
    }
  }

  const change = (id: string) => {
    setLastRun(null)
    setSelected((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : prev.length < maxSelection ? [...prev, id] : prev)
  }

  return <PageShell title="本地编排" subtitle="按顺序或分组读取受管实例的状态并汇总，不运行 DSH 任务或修改实例。" actions={<Button variant="ghost" onClick={() => push({ name: 'instances' })}><ArrowLeft size={13} /> 返回实例</Button>}>
    {!isDesktop ? <EmptyState icon={<Workflow size={20} />} title="仅桌面端可用" description="浏览器预览不执行本地编排，也不会提供模拟结果。" /> :
      <div className="space-y-3">
        <Card className="space-y-2 p-3">
          <label className="flex items-center gap-2"><Checkbox checked={enabled} disabled={busy} onChange={() => { setEnabled((x) => !x); setLastRun(null) }} /> 本次打开期间启用本地编排</label>
          <p className="text-sm text-ink-muted">默认关闭。每次都须手动开始，结果仅留在本页。只读 PHL 已观测到的状态，不代表 WebUI 健康检查。</p>
          <label className="block">读取顺序 <select className="rounded border border-ink/15 bg-surface p-1 text-sm" value={order} disabled={!enabled || busy} onChange={(e) => { setOrder(e.target.value === 'serial' ? 'serial' : 'parallel'); setLastRun(null) }}>
            <option value="parallel">并行读取后汇总</option><option value="serial">依选择顺序逐个读取后汇总</option>
          </select></label>
          {eligible.length !== selected.length && <p className="text-warn">已有实例移除或不再受管，请重新选择。</p>}
          {managed.length === 0 && <p>没有可读取的受管实例。</p>}
          <div className="space-y-1">
            {managed.map((i) => <label key={i.id} className="flex gap-2"><Checkbox disabled={!enabled || busy || (!selected.includes(i.id) && selected.length >= maxSelection)} checked={selected.includes(i.id)} onChange={() => change(i.id)} /> <span className="break-all">{i.name}</span></label>)}
            {eligible.length !== selected.length && <Button variant="ghost" disabled={busy} onClick={() => { setSelected(eligible); setLastRun(null) }}>移除已不可用的选择</Button>}
          </div>
          <p>读取最多 {maxSelection} 个实例。先取得各自的状态，再把这些结果传给汇总步骤。</p>
          {eligible.length > 0 && <p className="break-words text-sm text-ink-muted">{eligible.map((id) => names.get(id)).join(order === 'serial' ? ' → ' : ' ＋ ')} → 汇总</p>}
          <div className="flex items-center gap-2">
            <Button variant="primary" disabled={!enabled || !validScope || busy} onClick={() => void start()}>{result ? '重新读取' : '开始读取'}</Button>
            {busy && <Button variant="secondary" disabled={cancelling} onClick={() => { setCancelling(true); runRef.current?.abort() }}>{cancelling ? '正在取消…' : '取消'}</Button>}
          </div>
        </Card>
        {error && <Card tone="danger" className="p-3" role="alert">{error}</Card>}
        {result && <Card className="space-y-2 p-3" role="status">
          <h2 className="font-semibold">本次结果：{stateLabels[result.state] ?? result.state}</h2>
          {result.problem && <p className="text-warn">计划没有执行：请重新检查所选受管实例和步骤。</p>}
          <ul className="space-y-1">{result.outcomes.map((item) => <li key={item.stepId} className="break-all">
            {lastRun?.labels.get(item.stepId) ?? '未识别步骤'}：{stateLabels[item.state] ?? item.state}
            {item.artifact?.kind === 'status' && ` · ${instanceStateLabels[item.artifact.sample.status] ?? '状态未知'}`}
            {item.artifact?.kind === 'summary' && <span> · {Object.entries(item.artifact.counts).filter(([, count]) => count > 0).map(([status, count]) => `${instanceStateLabels[status] ?? '状态未知'} ${count}`).join('、') || '没有可汇总的状态'}</span>}
          </li>)}</ul>
          <details><summary className="cursor-pointer">步骤日志（{result.logs.length} 条）</summary><ol className="space-y-1 text-sm text-ink-muted">
            {result.logs.map((event, i) => <li key={i}>{lastRun?.labels.get(event.stepId) ?? '本次运行'}：{stateLabels[event.state] ?? eventLabels[event.state] ?? event.state}</li>)}
          </ol></details>
          <p className="text-sm text-ink-muted">本页不存储凭据、会话内容、日志正文或文件。状态读取很快，取消只影响尚未完成的步骤。</p>
        </Card>}
      </div>}
  </PageShell>
}
