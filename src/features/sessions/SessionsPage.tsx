import { useMemo, useRef, useState } from 'react'
import { ArrowLeft, History } from 'lucide-react'
import { PageShell } from '@/components/layout/Page'
import { PanelGroup, PanelItem, PanelShell } from '@/components/layout/Panel'
import { Button, Card, EmptyState, Input } from '@/components/ui'
import { isDesktop } from '@/lib/desktopCore'
import { indexSessionBrowser, readSessionBrowser, type SessionBrowserIndex, type SessionBrowserRead, type SessionIndexRow, type SessionUsageRow } from '@/lib/desktopSessions'
import { useInstanceStore, useUIStore } from '@/stores'
import { SessionActions } from './SessionActions'
import { filteredSessions, PAGE_SIZE, safeSessionSummary, usageRanking } from './presentation'
import { estimateUsageCost, formatUsageCostAmount, parseManualUsageSnapshot, parseUsageRates, USAGE_ESTIMATE_SCOPE, type ManualUsageSnapshot, type ManualUsageUnit, type UsageCurrency } from './usageCost'

export function SessionsPanel() {
  const push = useUIStore((s) => s.push)
  return <PanelShell><PanelGroup title="本地记录">
    <PanelItem icon={<ArrowLeft size={14} />} label="返回实例" onClick={() => push({ name: 'instances' })} />
    <PanelItem icon={<History size={14} />} label="会话与用量" active />
  </PanelGroup></PanelShell>
}

const date = (ms: number) => ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString().slice(0, 10) : '日期不明'
const groupLabel = { instanceId: '实例', project: '项目', model: '模型', dayStartMs: '日期（UTC）' }
type Group = keyof typeof groupLabel
const fmt = (n: number | null) => n === null ? '未记录' : n.toLocaleString('zh-CN')
const rateKey = (r: SessionUsageRow) => JSON.stringify([r.provider, r.model])

export function SessionsPage() {
  const instances = useInstanceStore((s) => s.instances)
  const push = useUIStore((s) => s.push)
  const toast = useUIStore((s) => s.toast)
  const [scope, setScope] = useState('')
  const [result, setResult] = useState<SessionBrowserIndex | null>(null)
  const [text, setText] = useState<SessionBrowserRead | null>(null)
  const [selected, setSelected] = useState<SessionIndexRow | null>(null)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [mode, setMode] = useState<'sessions' | 'usage'>('sessions')
  const [group, setGroup] = useState<Group>('instanceId')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [previewExport, setPreviewExport] = useState(false)
  const [rateModel, setRateModel] = useState('')
  const [currency, setCurrency] = useState<UsageCurrency>('CNY')
  const [inputPerMillion, setInputRate] = useState('')
  const [outputPerMillion, setOutputRate] = useState('')
  const [quotaUnit, setQuotaUnit] = useState<ManualUsageUnit>('tokens')
  const [quotaAmount, setQuotaAmount] = useState('')
  const [manualQuota, setManualQuota] = useState<ManualUsageSnapshot | null>(null)
  const [quotaInvalid, setQuotaInvalid] = useState(false)
  const active = useRef(false)
  const names = useMemo(() => new Map(instances.map((i) => [i.id, i.name])), [instances])
  const filtered = filteredSessions(result?.entries ?? [], names, query)
  const allUsage = result?.usage ?? []
  const models = new Map(allUsage.filter((r) => r.provider && r.model).map((r) => [rateKey(r), `${r.provider} / ${r.model}`]))
  const rates = parseUsageRates({ currency, inputPerMillion, outputPerMillion })
  const estimate = rates.ok && models.has(rateModel)
    ? estimateUsageCost(allUsage.filter((r) => rateKey(r) === rateModel), rates.rates, result?.partial)
    : null
  const run = async (action: () => Promise<void>) => {
    if (active.current) return
    active.current = true
    setBusy(true); setError('')
    try { await action() } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { active.current = false; setBusy(false) }
  }
  const scan = (next: typeof mode) => void run(async () => {
    setMode(next); setResult(null); setSelected(null); setText(null); setPage(0); setPreviewExport(false)
    const ids = instances.filter((i) => i.managementMode !== 'external' && (!scope || i.id === scope)).map((i) => i.id)
    const scan = await indexSessionBrowser(ids, next === 'usage')
    setResult(scan)
  })
  const open = (row: SessionIndexRow) => void run(async () => {
    setSelected(row); setText(null); setPreviewExport(false)
    setText(await readSessionBrowser(row))
  })
  const selectClass = 'rounded border border-ink/15 bg-surface px-2 py-1 text-sm text-ink'
  return (
    <PageShell title="会话与用量" subtitle="仅在本机读取受管实例，不修改会话，也不查询账户余额。"
      actions={<Button variant="ghost" onClick={() => push({ name: 'instances' })}><ArrowLeft size={13} /> 返回实例</Button>}>
      {!isDesktop ? <EmptyState icon={<History size={20} />} title="仅桌面端可用" description="浏览器预览不会加载真实会话或显示模拟用量。" /> : (
        <div className="flex flex-col gap-3">
          <Card className="flex flex-wrap items-center gap-2 p-3">
            <label>实例范围 <select disabled={busy} className={selectClass} value={scope} onChange={(e) => { setScope(e.target.value); setResult(null); setSelected(null); setText(null) }}>
              <option value="">全部受管实例</option>
              {instances.filter((i) => i.managementMode !== 'external').map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
            </select></label>
            <Button disabled={busy} onClick={() => scan('sessions')}>读取会话索引</Button>
            <Button variant="secondary" disabled={busy} onClick={() => scan('usage')}>读取已记录用量</Button>
            {busy && <span role="status">正在读取…</span>}
          </Card>
          {error && <Card tone="danger" className="p-3" role="alert">{error}</Card>}
          {result?.partial && <Card className="p-3 text-warn">只显示已读部分。无法读取或超限的记录不会算作零。无法读取 {result.unreadable} 项；未完整计入的历史 {result.skippedUsage} 项。</Card>}
          {result && mode === 'sessions' && <>
            <Card className="space-y-2 p-3">
              <Input aria-label="搜索实例、项目或会话 ID" value={query} placeholder="搜实例、项目或会话 ID" onChange={(e) => { setQuery(e.target.value); setPage(0) }} />
              {filtered.length === 0 && <p className="text-sm text-ink-muted">当前范围没有匹配的可读会话。</p>}
              {filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((row) => (
                <button type="button" className="block w-full truncate rounded px-2 py-1 text-left hover:bg-accent-soft" key={JSON.stringify([row.instanceId, row.project, row.sessionDir])}
                  disabled={busy} onClick={() => open(row)}>
                  {names.get(row.instanceId) ?? row.instanceId} · {row.project} · {date(row.createdAtMs)} · {row.id}
                </button>
              ))}
              <div className="flex items-center gap-2">
                <Button variant="ghost" disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</Button>
                <span>第 {page + 1} 页 · {filtered.length} 条</span>
                <Button variant="ghost" disabled={(page + 1) * PAGE_SIZE >= filtered.length} onClick={() => setPage(page + 1)}>下一页</Button>
              </div>
            </Card>
            {selected && text && <Card className="space-y-2 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="break-all font-semibold">{selected.id}</h2><Button variant="ghost" onClick={() => push({ name: 'instance', id: selected.instanceId })}>打开来源实例</Button></div>
              <p>只显示已记录的普通文本，不含工具结果和附件。{text.partial && ' 本段有截断或略过。'}</p>
              {text.messages.length === 0 && <p>未找到可展示的文本。</p>}
              {text.messages.map((m, i) => <div key={i} className="rounded bg-chrome/60 p-2"><strong>{m.role === 'user' ? '用户侧／上下文' : '助手'}</strong><p className="whitespace-pre-wrap break-words">{m.text}</p></div>)}
              <SessionActions key={JSON.stringify([selected.instanceId, selected.project, selected.sessionDir])} row={selected} />
              <Button variant="secondary" onClick={() => setPreviewExport((v) => !v)}>预览可分享摘要</Button>
              {previewExport && <>
                <p>只包含格式信息，不含正文、ID、项目名或路径。不是完整会话导出。</p>
                <pre className="whitespace-pre-wrap">{safeSessionSummary(selected)}</pre>
                <Button variant="secondary" onClick={() => void run(async () => { await navigator.clipboard.writeText(safeSessionSummary(selected)); toast({ kind: 'success', title: '已复制格式摘要' }) })}>复制此摘要</Button>
              </>}
            </Card>}
          </>}
          {result && mode === 'usage' && <Card className="space-y-3 p-3">
            <p>只统计能确认的助手消息记录，不是全部调用或账单。</p>
            <label>按 <select className={selectClass} value={group} onChange={(e) => setGroup(e.target.value as Group)}>{Object.entries(groupLabel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select> 汇总</label>
            <ul className="space-y-1">{usageRanking(allUsage, group).slice(0, 40).map(([key, v]) => <li key={key ?? 'unknown'} className="break-all">
              {(group === 'dayStartMs' && typeof key === 'number' ? date(key) : group === 'instanceId' && typeof key === 'string' ? names.get(key) ?? key : key) ?? '未记录'} · 消息 {fmt(v.count)} · 输入 {fmt(v.input)} · 输出 {fmt(v.output)}
            </li>)}</ul>
            {allUsage.length === 0 && <p>没有可核实的计量记录。</p>}
            <details><summary className="cursor-pointer">计量记录明细（最多显示前 40 行）</summary>
              {allUsage.slice(0, 40).map((r) => <p key={JSON.stringify([r.instanceId,r.project,r.provider,r.model,r.dayStartMs])} className="break-words">
                {date(r.dayStartMs)} · {r.provider ?? '来源未记录'} / {r.model ?? '模型未记录'} · 缓存读取 {fmt(r.cacheReadTokens)} · 缓存写入 {fmt(r.cacheWriteTokens)} · 总量 {fmt(r.totalTokens)}
              </p>)}
            </details>
            {models.size > 0 && <details><summary className="cursor-pointer">用手填单价估算</summary><div className="mt-2 space-y-2">
              <label>供应商／模型 <select className={selectClass} value={rateModel} onChange={(e) => { setRateModel(e.target.value); setInputRate(''); setOutputRate('') }}>
                <option value="">请选择</option>{[...models].map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select></label>
              <label>币种 <select className={selectClass} value={currency} onChange={(e) => { setCurrency(e.target.value as UsageCurrency); setInputRate(''); setOutputRate('') }}><option>CNY</option><option>USD</option></select></label>
              <Input aria-label="每百万输入 token 单价" placeholder="每百万输入 token 单价" inputMode="decimal" value={inputPerMillion} onChange={(e) => setInputRate(e.target.value)} />
              <Input aria-label="每百万输出 token 单价" placeholder="每百万输出 token 单价" inputMode="decimal" value={outputPerMillion} onChange={(e) => setOutputRate(e.target.value)} />
              <p>{USAGE_ESTIMATE_SCOPE}</p>
              <p role="status">{estimate ? `已记录小计：${formatUsageCostAmount(estimate) ?? '未知'}${estimate.coverage === 'partial' ? '（覆盖不完整）' : ''}` : rates.ok || rates.reason === 'missing' ? '请选择单一模型并填写两项单价。' : '单价须是非负数字，最多保留六位小数。'}</p>
            </div></details>}
            <details>
              <summary className="cursor-pointer">手记配额或余额</summary>
              <div className="mt-2 space-y-2">
                <p>不连接供应商。只记录你亲眼看到的值，本页关闭后清除，不从会话用量反推配额。</p>
                <label>单位 <select className={selectClass} value={quotaUnit} onChange={(e) => { setQuotaUnit(e.target.value as ManualUsageUnit); setQuotaAmount(''); setQuotaInvalid(false) }}>
                  <option value="tokens">Token</option><option value="requests">请求</option><option value="credits">积分</option><option>CNY</option><option>USD</option>
                </select></label>
                <Input aria-label="手填余额或剩余配额" value={quotaAmount} onChange={(e) => { setQuotaAmount(e.target.value); setQuotaInvalid(false) }} inputMode="decimal" />
                <Button variant="secondary" onClick={() => {
                  const value = parseManualUsageSnapshot({ remaining: quotaAmount, unit: quotaUnit, observedAtMs: Date.now() })
                  setQuotaInvalid(!value)
                  if (value) setManualQuota(value)
                }}>记录当前值</Button>
                {quotaInvalid && <p role="alert">请填写有效的非负数；Token 和请求数必须是整数。</p>}
                {manualQuota && <p role="status">手填快照：{manualQuota.remaining.toLocaleString('zh-CN', { maximumFractionDigits: 6 })} {manualQuota.unit} · {new Date(manualQuota.observedAtMs).toLocaleString('zh-CN')} · 非实时</p>}
              </div>
            </details>
          </Card>}
        </div>
      )}
    </PageShell>
  )
}
