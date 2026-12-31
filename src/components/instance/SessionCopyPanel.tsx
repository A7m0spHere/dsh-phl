import { tr } from '@/i18n'
import { parseThrownError } from '@/lib/errorCodes'
/**
 * Inline "对话迁移" panel for the instance detail 数据 card.
 *
 * It lets the user copy one or more of *this* instance's DSH sessions into
 * other managed instances — the spec's part-5分发 model (each target gets a
 * brand-new forked session, the source is untouched). Kept inline (not a
 * modal) because the only dialog primitive here is confirm/prompt, and a
 * multi-select target list deserves to stay in the instance's context.
 *
 * Only instances PHL owns a writable home for are selectable: an external
 * (in-place) instance's home is the user's own directory, so the backend
 * refuses writes there and we don't offer it as a target.
 */
import { useEffect, useState } from 'react'
import { ArrowRight, Check, Copy, X } from 'lucide-react'
import {
  copySessions,
  listSessions,
  type RemoteSessionCopyOutcome,
  type RemoteSessionInfo,
  type RemoteSessionProgress,
  type RemoteUnreadableSession,
} from '@/lib/desktop'
import { isDesktop } from '@/lib/desktopCore'
import { formatDateTime } from '@/lib/format'
import { useInstanceStore } from '@/stores/instanceStore'
import { useUIStore } from '@/stores/uiStore'
import { Badge, Button, Checkbox, Spinner } from '@/components/ui'

/**
 * The newest format generation a copy can re-identify: it rewrites the header
 * line's `seedLength`/`parentSession`, and only v0/v1 have a `seedLength` field.
 * Mirrors the Rust `codec::HEADER_FORK_MAX_GENERATION` — the backend refuses
 * these generations anyway, so this is the honest affordance, not the gate.
 */
const COPYABLE_MAX_FORMAT = 1

const whyNotCopyable = (formatVersion: number) =>
  tr('格式 v{0} 的会话无法迁移：它的继承前缀写在日志体内（session/end-seed 事件），', formatVersion) +
  tr('而复制只能改写 header 行 —— 强行复制会让目标实例起不来。该会话仍可正常打开与使用。')

export function SessionCopyPanel({
  instanceId,
  onCopied,
}: {
  instanceId: string
  /** Fired after a successful copy so the host card re-measures its count. */
  onCopied?: () => void
}) {
  const instances = useInstanceStore((s) => s.instances)
  const states = useInstanceStore((s) => s.states)
  const confirm = useUIStore((s) => s.confirm)
  const toast = useUIStore((s) => s.toast)

  const [sessions, setSessions] = useState<RemoteSessionInfo[] | null>(null)
  /** Conversations that exist on disk but cannot be read (#6): kept beside the
   * readable list so the panel can say "另有 N 条无法读取" instead of silently
   * hiding them behind a smaller count. */
  const [unreadable, setUnreadable] = useState<RemoteUnreadableSession[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [targets, setTargets] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  /** Live (session × target) completion while a copy runs — select-all makes
   *  this a grid worth counting. */
  const [progress, setProgress] = useState<RemoteSessionProgress | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setSessions(null)
    setUnreadable([])
    if (isDesktop) {
      listSessions(instanceId)
        .then((listing) => {
          if (!alive) return
          setSessions(listing.sessions)
          setUnreadable(listing.unreadable)
        })
        .catch((e) => alive && setError(parseThrownError(e).message))
    } else {
      setSessions([])
    }
    return () => {
      alive = false
    }
  }, [instanceId])

  // Targets: other instances PHL owns a copy home for, and that aren't running
  // (the backend also refuses a running target, so we pre-filter the obvious).
  const selectable = instances.filter(
    (i) =>
      i.id !== instanceId &&
      i.managementMode !== 'external' &&
      states[i.id]?.status !== 'running' &&
      states[i.id]?.status !== 'starting',
  )

  const toggle = (set: Set<string>, key: string) => {
    const next = new Set(set)
    next.has(key) ? next.delete(key) : next.add(key)
    return next
  }

  const run = async () => {
    const dirs = [...selected]
    const tgts = [...targets]
    if (!dirs.length || !tgts.length) return
    const ok = await confirm({
      title: tr('复制历史对话'),
      message: tr('把选中的 {0} 条对话复制到 {1} 个实例？', dirs.length, tgts.length),
      detail:
        tr('每个目标都会得到一条全新的对话（保留原内容与工作目录，并记录来源血缘）；本实例的原对话不受影响。'),
      confirmLabel: tr('复制'),
    })
    if (!ok) return
    setBusy(true)
    setProgress(null)
    setError(null)
    try {
      const out: RemoteSessionCopyOutcome[] = await copySessions(
        instanceId,
        dirs,
        tgts,
        (p) => setProgress(p),
      )
      toast({
        kind: 'success',
        title: tr('历史对话已复制'),
        message: tr('已生成 {0} 条新对话；在目标实例里启动 DSH 即可继续。', out.length),
      })
      setSelected(new Set())
      setTargets(new Set())
      // The source keeps its own count (copies never consume it), but every
      // touched instance's on-disk number moved — tell the host to re-measure.
      onCopied?.()
    } catch (e) {
      const msg = parseThrownError(e).message
      setError(msg)
      toast({ kind: 'error', title: tr('复制失败'), message: msg })
    } finally {
      setBusy(false)
      setProgress(null)
    }
  }

  if (!isDesktop) {
    return <p className="text-xs text-ink-faint">{tr('对话迁移需要桌面版 PHL 访问本地会话文件。')}</p>
  }
  if (sessions === null) {
    return error ? (
      <p className="text-xs text-warn">{error}</p>
    ) : (
      <div className="flex items-center gap-2 text-xs text-ink-faint">
        <Spinner size={13} /> {tr('正在列出会话…')}
      </div>
    )
  }
  if (sessions.length === 0 && unreadable.length === 0) {
    return <p className="text-xs text-ink-faint">{tr('该实例暂无可迁移的历史对话。')}</p>
  }
  if (sessions.length === 0 && unreadable.length > 0) {
    // Every conversation exists but none could be read — "无会话" here would
    // be a lie about the data (the exact #6 failure mode).
    return (
      <div className="mt-2 space-y-1 rounded-lg bg-surface-sunken p-2.5 ring-1 ring-inset ring-line">
        <p className="text-xs font-medium text-warn">
          {tr('该实例的')} {unreadable.length} {tr('条对话均无法读取，因此不可选择迁移。')}
        </p>
        <ul className="space-y-0.5">
          {unreadable.map((u) => (
            <li key={`${u.project}/${u.sessionDir}`} className="truncate text-xs text-ink-faint">
              {u.sessionDir} — {u.reason}
            </li>
          ))}
        </ul>
      </div>
    )
  }
  if (selectable.length === 0) {
    return (
      <p className="text-xs text-ink-faint">
        {tr('没有可作为目标的其他受管实例。先新建实例或用「接入本机 DSH」添加一个，再来复制。')}
      </p>
    )
  }

  // Sessions a copy can actually carry: newer generations keep their inherited
  // prefix in the log body, which only DSH can write.
  const copyableDirs = sessions.filter((s) => s.formatVersion <= COPYABLE_MAX_FORMAT).map((s) => s.sessionDir)
  const blocked = sessions.length - copyableDirs.length

  return (
    <div className="mt-2 flex flex-col gap-2 rounded-lg bg-surface-sunken p-2.5 ring-1 ring-inset ring-line">
      <div>
        <div className="mb-1 flex items-center justify-between gap-2">
          <p className="text-xs font-medium text-ink-muted">
            {tr('选择对话（')}{sessions.length}{tr('）')}
            {selected.size > 0 && <span className="ml-1.5 text-accent-ink">{tr('已选')} {selected.size}</span>}
          </p>
          <button
            className="text-xs text-accent hover:underline disabled:text-ink-faint disabled:no-underline"
            disabled={copyableDirs.length === 0}
            onClick={() =>
              setSelected(
                copyableDirs.length > 0 && copyableDirs.every((d) => selected.has(d))
                  ? new Set()
                  : new Set(copyableDirs),
              )
            }
          >
            {copyableDirs.length > 0 && copyableDirs.every((d) => selected.has(d))
              ? tr('取消全选')
              : tr('全选（{0}）', copyableDirs.length)}
          </button>
        </div>
        <div className="max-h-44 space-y-1 overflow-y-auto">
          {sessions.map((s) => {
            const copyable = s.formatVersion <= COPYABLE_MAX_FORMAT
            return (
              <label
                key={s.sessionDir}
                title={copyable ? undefined : whyNotCopyable(s.formatVersion)}
                className={`flex items-center gap-2 text-sm ${copyable ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}`}
              >
                <Checkbox
                  checked={selected.has(s.sessionDir)}
                  disabled={!copyable}
                  onChange={() => copyable && setSelected(toggle(selected, s.sessionDir))}
                />
                <span className="min-w-0 flex-1 truncate">
                  <span className="block truncate text-ink">
                    {s.id.replace(/^session-/, '').slice(0, 8)}
                    {s.parent ? ' ' + tr('· 由复制而来') : ''}
                  </span>
                  <span className="block truncate text-xs text-ink-faint">
                    {s.cwd ?? s.project} · {formatDateTime(s.createdAtMs)}
                  </span>
                </span>
                {s.originSubagent && <Badge tone="neutral">{tr('子代理')}</Badge>}
                {!copyable && <Badge tone="warn">v{s.formatVersion} {tr('不可迁移')}</Badge>}
              </label>
            )
          })}
          {unreadable.map((u) => (
            <div
              key={`${u.project}/${u.sessionDir}`}
              title={u.reason}
              className="flex cursor-not-allowed items-center gap-2 text-sm opacity-60"
            >
              <Checkbox
                checked={false}
                disabled
                onChange={() => {}}
                aria-label={tr('不可读取的会话 {0}', u.sessionDir)}
              />
              <span className="min-w-0 flex-1 truncate">
                <span className="block truncate text-ink">{u.sessionDir}</span>
                <span className="block truncate text-xs text-ink-faint">{u.reason}</span>
              </span>
              <Badge tone="danger">{tr('无法读取')}</Badge>
            </div>
          ))}
        </div>
        {blocked > 0 && (
          <p className="mt-1 text-xs text-ink-faint">
            {tr('其中')} {blocked} {tr('条是较新的格式（v2 及以上），继承前缀在日志体内，只能由 DSH 自己分叉，PHL 无法安全迁移 —— 它们照常可用，只是不能复制到别的实例。')}
          </p>
        )}
        {unreadable.length > 0 && (
          <p className="mt-1 text-xs text-warn">
            {tr('另有')} {unreadable.length} {tr('条对话存在于磁盘但无法读取（格式过新、损坏或读取失败），已如实列出、 不参与迁移；它们仍保留在该实例中，不受影响。')}
          </p>
        )}
      </div>
      <div>
        <p className="mb-1 text-xs font-medium text-ink-muted">{tr('目标实例')}</p>
        <div className="flex flex-wrap gap-1.5">
          {selectable.map((i) => {
            const on = targets.has(i.id)
            return (
              <button
                key={i.id}
                onClick={() => setTargets(toggle(targets, i.id))}
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs ring-1 transition-colors ${
                  on ? 'bg-accent text-accent-on ring-accent' : 'bg-surface text-ink-muted ring-line hover:ring-line-strong'
                }`}
              >
                {on ? <Check size={11} /> : <ArrowRight size={11} />}
                {i.name}
              </button>
            )
          })}
        </div>
      </div>
      {error && sessions.length > 0 && <p className="text-xs text-warn">{error}</p>}
      <div className="flex items-center justify-end gap-2">
        {(selected.size > 0 || targets.size > 0) && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setSelected(new Set())
              setTargets(new Set())
            }}
          >
            <X size={12} />
            {tr('清空')}
          </Button>
        )}
        <Button
          size="sm"
          variant="primary"
          disabled={!selected.size || !targets.size || busy}
          onClick={() => void run()}
        >
          {busy ? <Spinner size={12} weight={2.6} /> : <Copy size={12} />}
          {busy && progress
            ? tr('正在复制 {0}/{1}…', progress.done, progress.total)
            : tr('复制到其他实例（{0}→{1}）', selected.size, targets.size)}
        </Button>
      </div>
    </div>
  )
}
