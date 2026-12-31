import { language, tr } from '@/i18n'
import { useMemo, useRef, useState } from 'react'
import { History } from 'lucide-react'
import { PageShell } from '@/components/layout/Page'
import { Button, Card, EmptyState, Input } from '@/components/ui'
import { isDesktop } from '@/lib/desktopCore'
import { indexSessionBrowser, readSessionBrowser, type SessionBrowserIndex, type SessionBrowserRead, type SessionIndexRow } from '@/lib/desktopSessions'
import { useInstanceStore, useUIStore } from '@/stores'
import { SessionActions } from './SessionActions'
import { filteredSessions, PAGE_SIZE, safeSessionSummary, usageRanking } from './presentation'

const date = (ms: number) => ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString().slice(0, 10) : tr('日期不明')
const groupLabel = { get instanceId() { return tr('实例') }, get project() { return tr('项目') }, get model() { return tr('模型') }, get dayStartMs() { return tr('日期（UTC）') } }
type Group = keyof typeof groupLabel
const fmt = (n: number | null) => n === null ? tr('未记录') : n.toLocaleString(language())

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
  const active = useRef(false)
  const names = useMemo(() => new Map(instances.map((i) => [i.id, i.name])), [instances])
  const filtered = filteredSessions(result?.entries ?? [], names, query)
  const allUsage = result?.usage ?? []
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
    <PageShell title={tr('会话与用量')} subtitle={tr('仅读取本机受管实例的会话和已记录的 Token 用量。')}>
      {!isDesktop ? <EmptyState icon={<History size={20} />} title={tr('仅桌面端可用')} description={tr('浏览器预览不会加载真实会话或显示模拟用量。')} /> : (
        <div className="flex flex-col gap-3">
          <Card className="flex flex-wrap items-center gap-2 p-3">
            <label>{tr('实例范围')} <select disabled={busy} className={selectClass} value={scope} onChange={(e) => { setScope(e.target.value); setResult(null); setSelected(null); setText(null) }}>
              <option value="">{tr('全部受管实例')}</option>
              {instances.filter((i) => i.managementMode !== 'external').map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
            </select></label>
            <Button disabled={busy} onClick={() => scan('sessions')}>{tr('读取会话索引')}</Button>
            <Button variant="secondary" disabled={busy} onClick={() => scan('usage')}>{tr('读取已记录用量')}</Button>
            {busy && <span role="status">{tr('正在读取…')}</span>}
          </Card>
          {error && <Card tone="danger" className="p-3" role="alert">{error}</Card>}
          {result?.partial && <Card className="p-3 text-warn">{tr('只显示已读部分。无法读取或超限的记录不会算作零。无法读取')} {result.unreadable} {tr('项；未完整计入的历史')} {result.skippedUsage} {tr('项。')}</Card>}
          {result && mode === 'sessions' && <>
            <Card className="space-y-2 p-3">
              <Input aria-label={tr('搜索实例、项目或会话 ID')} value={query} placeholder={tr('搜实例、项目或会话 ID')} onChange={(e) => { setQuery(e.target.value); setPage(0) }} />
              {filtered.length === 0 && <p className="text-sm text-ink-muted">{tr('当前范围没有匹配的可读会话。')}</p>}
              {filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((row) => (
                <button type="button" className="block w-full truncate rounded px-2 py-1 text-left hover:bg-accent-soft" key={JSON.stringify([row.instanceId, row.project, row.sessionDir])}
                  disabled={busy} onClick={() => open(row)}>
                  {names.get(row.instanceId) ?? row.instanceId} · {row.project} · {date(row.createdAtMs)} · {row.id}
                </button>
              ))}
              <div className="flex items-center gap-2">
                <Button variant="ghost" disabled={page === 0} onClick={() => setPage(page - 1)}>{tr('上一页')}</Button>
                <span>{tr('第 {0} 页 · {1} 条', page + 1, filtered.length)}</span>
                <Button variant="ghost" disabled={(page + 1) * PAGE_SIZE >= filtered.length} onClick={() => setPage(page + 1)}>{tr('下一页')}</Button>
              </div>
            </Card>
            {selected && text && <Card className="space-y-2 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="break-all font-semibold">{selected.id}</h2><Button variant="ghost" onClick={() => push({ name: 'instance', id: selected.instanceId })}>{tr('打开来源实例')}</Button></div>
              <p>{tr('只显示已记录的普通文本，不含工具结果和附件。')}{text.partial && ' ' + tr('本段有截断或略过。')}</p>
              {text.messages.length === 0 && <p>{tr('未找到可展示的文本。')}</p>}
              {text.messages.map((m, i) => <div key={i} className="rounded bg-chrome/60 p-2"><strong>{m.role === 'user' ? tr('用户侧／上下文') : tr('助手')}</strong><p className="whitespace-pre-wrap break-words">{m.text}</p></div>)}
              <SessionActions key={JSON.stringify([selected.instanceId, selected.project, selected.sessionDir])} row={selected} />
              <Button variant="secondary" onClick={() => setPreviewExport((v) => !v)}>{tr('预览可分享摘要')}</Button>
              {previewExport && <>
                <p>{tr('只包含格式信息，不含正文、ID、项目名或路径。不是完整会话导出。')}</p>
                <pre className="whitespace-pre-wrap">{safeSessionSummary(selected)}</pre>
                <Button variant="secondary" onClick={() => void run(async () => { await navigator.clipboard.writeText(safeSessionSummary(selected)); toast({ kind: 'success', title: tr('已复制格式摘要') }) })}>{tr('复制此摘要')}</Button>
              </>}
            </Card>}
          </>}
          {result && mode === 'usage' && <Card className="space-y-3 p-3">
            <p>{tr('只统计能确认的助手消息记录，不是全部调用或账单。')}</p>
            <label>{tr('按')} <select className={selectClass} value={group} onChange={(e) => setGroup(e.target.value as Group)}>{Object.entries(groupLabel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select> {tr('汇总')}</label>
            <ul className="space-y-1">{usageRanking(allUsage, group).slice(0, 40).map(([key, v]) => <li key={key ?? 'unknown'} className="break-all">
              {(group === 'dayStartMs' && typeof key === 'number' ? date(key) : group === 'instanceId' && typeof key === 'string' ? names.get(key) ?? key : key) ?? tr('未记录')} {tr('· 消息')} {fmt(v.count)} {tr('· 输入')} {fmt(v.input)} {tr('· 输出')} {fmt(v.output)}
            </li>)}</ul>
            {allUsage.length === 0 && <p>{tr('没有可核实的计量记录。')}</p>}
            <details><summary className="cursor-pointer">{tr('计量记录明细（最多显示前 40 行）')}</summary>
              {allUsage.slice(0, 40).map((r) => <p key={JSON.stringify([r.instanceId,r.project,r.provider,r.model,r.dayStartMs])} className="break-words">
                {date(r.dayStartMs)} · {r.provider ?? tr('来源未记录')} / {r.model ?? tr('模型未记录')} {tr('· 缓存读取')} {fmt(r.cacheReadTokens)} {tr('· 缓存写入')} {fmt(r.cacheWriteTokens)} {tr('· 总量')} {fmt(r.totalTokens)}
              </p>)}
            </details>
          </Card>}
        </div>
      )}
    </PageShell>
  )
}
