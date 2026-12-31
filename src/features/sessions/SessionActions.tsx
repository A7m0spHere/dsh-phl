import { tr } from '@/i18n'
import { useReducer, useRef, useState } from 'react'
import { Button } from '@/components/ui'
import { previewSessionExport, type SessionIndexRow } from '@/lib/desktopSessions'
import { useInstanceStore } from '@/stores'
import { approvedText, downloadReviewedText, updateDraft } from './reviewedExport'

/** Mounted with the full session key by the reader; draft and consent never carry to another record. */
export function SessionActions({ row }: { row: SessionIndexRow }) {
  const live = useInstanceStore((s) => s.states[row.instanceId])
  const managed = useInstanceStore((s) => s.instances.some((i) => i.id === row.instanceId && i.managementMode !== 'external'))
  const canOpen = managed && live?.status === 'running' && Boolean(live.webUrl) && !live.lastWebuiError
  const [draft, dispatch] = useReducer(updateDraft, null)
  const [pending, setPending] = useState(false)
  const [note, setNote] = useState('')
  const lock = useRef(false)
  const eligibleText = approvedText(draft)
  const task = async (act: () => Promise<void>) => {
    if (lock.current) return
    lock.current = true
    setPending(true); setNote('')
    try { await act() } catch { setNote(tr('未完成操作。请重试，或取消预览；不会改动原会话。')) }
    finally { lock.current = false; setPending(false) }
  }
  return <section className="mt-3 space-y-2 border-t border-ink/10 pt-3" aria-label={tr('恢复与本地导出')}>
    <p className="text-sm text-ink-muted">{tr('继续对话请在来源实例的 DSH WebUI 中手动选择会话。')}{!canOpen && ' ' + tr('来源实例未运行、没有已确认的 WebUI 地址或 WebUI 异常。')}</p>
    <div className="flex flex-wrap gap-2">
      <Button variant="secondary" disabled={pending || !canOpen} onClick={() => void task(async () => {
        const store = useInstanceStore.getState()
        const state = store.states[row.instanceId]
        const source = store.byId(row.instanceId)
        if (!source || source.managementMode === 'external' || state?.status !== 'running' || !state.webUrl || state.lastWebuiError) {
          setNote(tr('来源实例当前不可用；没有启动或恢复会话。'))
          return
        }
        const r = await store.openWebUi(row.instanceId)
        setNote(r.ok ? tr('已打开来源实例的 WebUI，请在历史记录中手动选择本会话。') : tr('未打开来源实例的 WebUI；请查看实例状态。'))
      })}>{tr('打开来源 WebUI')}</Button>
      {!draft && <Button variant="secondary" disabled={pending} onClick={() => void task(async () => {
        const preview = await previewSessionExport(row)
        dispatch({ type: 'open', preview })
      })}>{tr('准备正文导出草稿')}</Button>}
    </div>
    {draft && <div className="space-y-2">
      <p>{tr('下面是待核对的文本，不是原始日志。自动过滤已遮盖')} {draft.redactedLines} {tr('行，仍可能漏掉个人信息或凭据。')}{draft.partial && ' ' + tr('仅包含部分记录，并非完整对话。')}</p>
      <label className="block text-sm">{tr('本地导出草稿（可编辑）')}
        <textarea rows={8} disabled={pending} value={draft.text} spellCheck={false}
          onChange={(e) => { dispatch({ type: 'edit', text: e.target.value }); setNote('') }}
          className="mt-1 block w-full rounded border border-ink/20 bg-surface p-2 text-sm text-ink" />
      </label>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={draft.reviewed} disabled={pending || !draft.text.trim()}
        onChange={(e) => dispatch({ type: 'review', value: e.target.checked })} />{tr('我已逐项核对，愿意导出上面这段文字')}</label>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={pending || eligibleText === null} onClick={() => void task(async () => {
          if (eligibleText === null) return
          await navigator.clipboard.writeText(eligibleText)
          setNote(tr('已复制核对过的草稿。系统剪贴板历史或同步由你的设备设置决定。'))
        })}>{tr('复制已核对的文本')}</Button>
        <Button variant="secondary" disabled={pending || eligibleText === null} onClick={() => void task(async () => {
          if (eligibleText === null) return
          downloadReviewedText(eligibleText)
          setNote(tr('已请求下载本地 .txt；若没有保存提示，可选择复制文本。'))
        })}>{tr('下载 .txt')}</Button>
        <Button variant="ghost" disabled={pending} onClick={() => { dispatch({ type: 'close' }); setNote(tr('已丢弃导出草稿。')) }}>{tr('丢弃草稿')}</Button>
      </div>
    </div>}
    {pending && <p role="status">{tr('正在处理…')}</p>}
    {note && <p role="status">{note}</p>}
  </section>
}
