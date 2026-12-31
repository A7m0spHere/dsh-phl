import { tr } from '@/i18n'
import { useEffect } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  FolderSearch,
  HardDriveDownload,
  Link2,
  RefreshCw,
  ScanSearch,
  X,
} from 'lucide-react'
import { formatBytes, formatDateTime } from '@/lib/format'
import { isDesktop } from '@/lib/desktopCore'
import type { RemoteDshCandidate } from '@/lib/desktop'
import { useAdoptionStore } from '@/stores/adoptionStore'
import { useCatalogStore, useUIStore } from '@/stores'
import {
  Badge,
  Button,
  Card,
  Checkbox,
  EmptyState,
  Input,
  ProgressBar,
  SectionCard,
  Select,
  Skeleton,
  Spinner,
} from '@/components/ui'
import { PageShell } from '@/components/layout/Page'

/* ------------------------------------------------------------------ *
 * page — one screen per wizard step
 * ------------------------------------------------------------------ */

export function AdoptDshPage() {
  const step = useAdoptionStore((s) => s.step)
  const reset = useAdoptionStore((s) => s.reset)
  const push = useUIStore((s) => s.push)

  // Leaving the flow clears the transient draft so the next entry starts clean.
  useEffect(() => () => reset(), [reset])

  return (
    <PageShell
      title={tr('接入本机 DSH')}
      subtitle={tr('扫描这台机器上已有的 DSH，选一个接入成 PHL 实例。推荐复制到 PHL，原环境保持不变。')}
      actions={
        <Button variant="ghost" onClick={() => push({ name: 'instances' })}>
          <ArrowLeft size={13} />
          {tr('返回')}
        </Button>
      }
    >
      {step === 'discover' && <DiscoverStep />}
      {step === 'configure' && <ConfigureStep />}
      {step === 'preview' && <PreviewStep />}
      {step === 'progress' && <ProgressStep />}
    </PageShell>
  )
}

/* ------------------------------ discover ------------------------------ */

function DiscoverStep() {
  const {
    candidates,
    scanState,
    scanError,
    selectedId,
    rescan,
    addHomeManually,
    addExecutableManually,
    select,
    toConfigure,
  } = useAdoptionStore()
  useEffect(() => {
    if (isDesktop) void rescan()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="flex flex-col gap-3">
      {!isDesktop && (
        <EmptyState
          icon={<FolderSearch size={20} />}
          title={tr('桌面端功能')}
          description={tr('自动发现与接入需要桌面版 PHL 访问本机文件系统。在浏览器模式（npm run dev）下此流程不可用。')}
        />
      )}

      {isDesktop && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => void rescan()} disabled={scanState === 'scanning'}>
              <RefreshCw size={13} className={scanState === 'scanning' ? 'animate-spin' : undefined} />
              {scanState === 'scanning' ? tr('扫描中…') : tr('重新扫描')}
            </Button>
            <Button variant="ghost" onClick={() => void addHomeManually()}>
              <FolderSearch size={13} />
              {tr('选择 DSH_HOME')}
            </Button>
            <Button variant="ghost" onClick={() => void addExecutableManually()}>
              <ScanSearch size={13} />
              {tr('选择 DSH 可执行文件')}
            </Button>
          </div>

          {scanError && (
            <Card tone="danger" className="p-3 text-sm text-ink">
              <div className="flex items-start gap-2">
                <AlertTriangle size={14} className="mt-0.5 shrink-0 text-danger" />
                <span>{tr('扫描失败：')}{scanError}</span>
              </div>
            </Card>
          )}

          {scanState === 'scanning' && candidates.length === 0 ? (
            <div className="flex flex-col gap-2">
              {[0, 1].map((i) => (
                <Skeleton key={i} className="h-[92px]" />
              ))}
            </div>
          ) : candidates.length === 0 ? (
            <EmptyState
              icon={<HardDriveDownload size={20} />}
              title={tr('未发现本机 DSH')}
              description={tr('没有扫描到已存在的 DSH 环境。如果你的 DSH 不在默认位置，用上方“选择 DSH_HOME”手动指定它。')}
            />
          ) : (
            <>
              <p className="text-xs text-ink-faint">
                {tr('发现')} {candidates.length} {tr('个 DSH 环境')}
                {candidates.some((c) => c.alreadyManaged) && tr('（灰色为已被 PHL 管理的实例）')}
              </p>
              {candidates.map((c) => (
                <CandidateRow
                  key={c.id}
                  candidate={c}
                  selected={c.id === selectedId}
                  onSelect={() => select(c.id)}
                />
              ))}
              <div className="mt-1 flex justify-end">
                <Button
                  variant="primary"
                  onClick={() => void toConfigure()}
                  disabled={!selectedId}
                >
                  {tr('下一步')}
                  <ArrowRight size={13} />
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}

const SOURCE_LABEL: Record<RemoteDshCandidate['source'], string> = {
  get env() { return tr('环境变量') },
  get defaultHome() { return tr('默认目录') },
  get path() { return tr('PATH 命令') },
  get manual() { return tr('手动选择') },
}

function CandidateRow({
  candidate,
  selected,
  onSelect,
}: {
  candidate: RemoteDshCandidate
  selected: boolean
  onSelect: () => void
}) {
  const dim = candidate.alreadyManaged
  return (
    <Card
      interactive
      tone={selected && !dim ? 'accent' : 'default'}
      className={`p-3 ${dim ? 'opacity-60' : ''}`}
      onClick={() => !dim && onSelect()}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-ink">{candidate.displayName}</h3>
            <Badge tone="neutral">{SOURCE_LABEL[candidate.source]}</Badge>
            {candidate.confidence !== 'high' && <Badge tone="warn">{tr('低置信度')}</Badge>}
          </div>
          <p className="mt-0.5 truncate font-mono text-[11px] text-ink-faint">{candidate.dshHome}</p>
        </div>
        {candidate.alreadyManaged ? (
          <span className="shrink-0 text-xs text-ink-faint">
            {candidate.managedInstance ? tr('已由「{0}」管理', candidate.managedInstance.name) : tr('已被 PHL 管理')}
          </span>
        ) : (
          selected && <Badge tone="accent">{tr('已选择')}</Badge>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-muted">
        <span>{tr('版本')} {candidate.detectedVersion ?? tr('未知')}</span>
        <span>{tr('插件')} {candidate.pluginCount}</span>
        <span>{tr('历史对话')} {candidate.sessionCount}</span>
        <span>{tr('约')} {formatBytes(candidate.sizeBytes)}</span>
      </div>

      {candidate.warnings.length > 0 && (
        <ul className="mt-2 flex flex-col gap-0.5 text-[11px] text-ink-faint">
          {candidate.warnings.map((w, i) => (
            <li key={i}>· {w}</li>
          ))}
        </ul>
      )}
    </Card>
  )
}

/* ------------------------------ configure ----------------------------- */

function ConfigureStep() {
  const name = useAdoptionStore((s) => s.name)
  const mode = useAdoptionStore((s) => s.mode)
  const strategy = useAdoptionStore((s) => s.sessionStrategy)
  const versionId = useAdoptionStore((s) => s.versionId)
  const setName = useAdoptionStore((s) => s.setName)
  const setMode = useAdoptionStore((s) => s.setMode)
  const setStrategy = useAdoptionStore((s) => s.setSessionStrategy)
  const selectedDirs = useAdoptionStore((s) => s.selectedSessionDirs)
  const back = useAdoptionStore((s) => s.back)
  const toPreview = useAdoptionStore((s) => s.toPreview)
  const candidate = useAdoptionStore((s) => s.selected())
  const versions = useCatalogStore((s) => s.versions)

  if (!candidate) {
    // A reload of a deep hash can drop the transient draft (nothing persists
    // it). Never mutate the store during render — show a way back instead.
    return (
      <EmptyState
        icon={<AlertTriangle size={20} />}
        title={tr('未选择 DSH 环境')}
        description={tr('会话状态已丢失，请回到发现步骤重新选择一个环境。')}
        action={
          <Button variant="secondary" onClick={back}>
            <ArrowLeft size={13} />
            {tr('返回发现')}
          </Button>
        }
      />
    )
  }
  const copy = mode === 'managed-copy'

  return (
    <div className="flex flex-col gap-3">
      <SectionCard title={tr('实例名称')} description={tr('接入后在 PHL 里显示的名字。')}>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={candidate.displayName} />
      </SectionCard>

      <DSHVersionCard candidate={candidate} />

      <SectionCard title={tr('接入模式')} description={tr('两种模式都让原 DSH 可以继续在 PHL 之外单独使用。')}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <ModeCard
            active={copy}
            icon={<Copy size={15} />}
            title={tr('复制到 PHL')}
            recommended
            description={tr('把环境复制进 PHL 实例目录，原 DSH 完全不变。误操作只损失磁盘。')}
            onSelect={() => setMode('managed-copy')}
          />
          <ModeCard
            active={!copy}
            icon={<Link2 size={15} />}
            title={tr('原地接入')}
            advanced
            description={tr('PHL 直接管理这个目录：能启动、能看，但快照还原、插件改动等写操作会被禁用。')}
            onSelect={() => setMode('external')}
          />
        </div>
        {!copy && (
          <div className="mt-2 flex items-start gap-2 rounded-lg bg-sunken p-2.5 text-xs text-ink-muted">
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn" />
            <span>{tr('原地接入会继续使用现有 DSH_HOME，因此现有历史对话仍然存在——PHL 不会、也无法隐藏它。')}</span>
          </div>
        )}
      </SectionCard>

      {copy && (
        <SectionCard title={tr('历史对话')} description={tr('决定是否把源 DSH 的会话数据一起复制进来。')}>
          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2 text-sm text-ink">
              <input
                type="radio"
                name="strategy"
                checked={strategy === 'all'}
                onChange={() => setStrategy('all')}
              />
              {tr('全部迁移（含 sessions 数据）')}
            </label>
            <label className="flex items-center gap-2 text-sm text-ink">
              <input
                type="radio"
                name="strategy"
                checked={strategy === 'none'}
                onChange={() => setStrategy('none')}
              />
              {tr('不迁移（只复制配置与插件环境）')}
            </label>
            <label className="flex items-center gap-2 text-sm text-ink">
              <input
                type="radio"
                name="strategy"
                checked={strategy === 'selected'}
                onChange={() => setStrategy('selected')}
              />
              {tr('按对话选择迁移（只带走勾选的对话）')}
            </label>
          </div>
          {strategy === 'selected' && <SessionPicker />}
        </SectionCard>
      )}

      <SectionCard title={tr('将随环境一起接入')} description={tr('这些不单独可选——复制保持环境完整可用。')}>
        <div className="flex flex-col gap-1.5 text-sm text-ink-muted">
          <span className="flex items-center gap-2"><Check size={13} className="text-ok" /> {tr('配置（settings.yaml、profile）')}</span>
          <span className="flex items-center gap-2"><Check size={13} className="text-ok" /> {tr('插件（')}{candidate.pluginCount} {tr('个已安装）')}</span>
          <span className="flex items-center gap-2"><Check size={13} className="text-ok" /> {tr('会话数据（按上方策略）')}</span>
          <span className="flex items-center gap-2"><X size={13} className="text-ink-faint" /> {tr('API Key / 凭据不自动迁移，接入后需重新确认')}</span>
          <span className="flex items-center gap-2"><X size={13} className="text-ink-faint" /> {tr('不复制工作区（workspace）里的项目文件')}</span>
        </div>
      </SectionCard>

      <div className="flex justify-between">
        <Button variant="ghost" onClick={back}>
          <ArrowLeft size={13} />
          {tr('上一步')}
        </Button>
        <Button
          variant="primary"
          disabled={
            (copy && strategy === 'selected' && selectedDirs.length === 0) ||
            !versions.some((v) => v.id === versionId && v.state.kind === 'installed')
          }
          onClick={() => void toPreview()}
        >
          {tr('预览')}
          <ArrowRight size={13} />
        </Button>
      </div>
    </div>
  )
}

/* --------------------------- version binding --------------------------- */

/**
 * The DSH version the adopted instance will run. The copy only carries the
 * configuration, plugins and conversations — program files come from PHL's
 * version store at launch — so adoption must end with a real `dsh-<ver>`
 * binding. Persisting the bare detected version used to leave the instance
 * pinned to a phantom: shown but unresolvable, not rebindable, not
 * launchable (see `lib/instanceVersion`).
 */
function DSHVersionCard({ candidate }: { candidate: RemoteDshCandidate }) {
  const versionId = useAdoptionStore((s) => s.versionId)
  const setVersionId = useAdoptionStore((s) => s.setVersionId)
  const versions = useCatalogStore((s) => s.versions)
  const navigate = useUIStore((s) => s.navigate)
  const installed = versions.filter((v) => v.state.kind === 'installed')
  const detected = candidate.detectedVersion
  const matched = detected
    ? installed.find((v) => v.id === `dsh-${detected}` || v.name === detected)
    : undefined

  const hint = matched
    ? tr('检测到源环境使用 DSH {0}，已为你预选。', detected)
    : detected
      ? tr('检测到版本 {0}，但它不在 PHL 版本库中——上方所选版本将运行这份环境；想保持一致可先到「环境 → DSH 版本」页下载。', detected)
      : tr('未能检测到源环境的版本，请选择一个用于运行的版本。')

  return (
    <SectionCard title={tr('DSH 版本')} description={tr('实例启动时使用的 DSH 程序版本；接入只带走配置、插件与对话。')}>
      {installed.length === 0 ? (
        <div className="flex items-start justify-between gap-3 rounded-lg bg-sunken p-2.5">
          <span className="text-xs text-ink-muted">
            {tr('版本库里还没有已安装的 DSH 版本。先到「环境 → DSH 版本」页下载一个，再回来继续接入。')}
          </span>
          <Button size="sm" variant="secondary" onClick={() => navigate({ name: 'versions' })}>
            <HardDriveDownload size={13} />
            {tr('去下载')}
          </Button>
        </div>
      ) : (
        <div>
          <div className="mb-1 text-sm font-medium text-ink">{tr('运行版本')}</div>
          <Select value={versionId} onChange={(e) => setVersionId(e.target.value)}>
            {installed.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </Select>
          <p className="mt-1.5 text-xs leading-relaxed text-ink-faint">{hint}</p>
        </div>
      )}
    </SectionCard>
  )
}

/* --------------------------- session picker ---------------------------- */

/**
 * The "选择对话" list for the copy-mode wizard. Rows mirror the instance
 * detail's migration panel (id prefix, cwd, date) so a conversation looks
 * the same in both places. Listing happens against the *source* home via
 * `list_adoption_sessions`; a session the user picks but that has since
 * vanished fails the backend preview with a clear message, never silently.
 */
function SessionPicker() {
  const sessions = useAdoptionStore((s) => s.sourceSessions)
  const unreadable = useAdoptionStore((s) => s.sourceSessionsUnreadable)
  const error = useAdoptionStore((s) => s.sourceSessionsError)
  const selected = useAdoptionStore((s) => s.selectedSessionDirs)
  const toggle = useAdoptionStore((s) => s.toggleSessionDir)
  const setDirs = useAdoptionStore((s) => s.setSessionDirs)
  const reload = useAdoptionStore((s) => s.loadSourceSessions)

  return (
    <div className="mt-2 rounded-lg bg-surface-sunken p-2.5 ring-1 ring-inset ring-line">
      {error && (
        <div className="flex items-center justify-between gap-2 text-xs text-warn">
          <span>{tr('读取源对话失败：')}{error}</span>
          <Button size="sm" variant="ghost" onClick={() => void reload()}>
            <RefreshCw size={12} />
            {tr('重试')}
          </Button>
        </div>
      )}
      {!error && sessions === null && (
        <div className="flex items-center gap-2 text-xs text-ink-faint">
          <Spinner size={13} /> {tr('正在列出历史对话…')}
        </div>
      )}
      {!error && sessions !== null && sessions.length === 0 && unreadable.length === 0 && (
        <p className="text-xs text-ink-faint">{tr('源目录中没有可迁移的历史对话。')}</p>
      )}
      {!error && sessions !== null && (sessions.length > 0 || unreadable.length > 0) && (
        <>
          <div className="mb-1 flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-ink-muted">
              {tr('选择对话（')}{sessions.length}{tr('）· 已选')} {selected.length}
            </p>
            {/* 全选/取消全选 — a long conversation list must not cost one
                click per row (same affordance as the detail page panel). */}
            {sessions.length > 0 && (
              <button
                className="text-xs text-accent hover:underline"
                onClick={() =>
                  setDirs(
                    selected.length === sessions.length
                      ? []
                      : sessions.map((s) => s.sessionDir),
                  )
                }
              >
                {selected.length === sessions.length ? tr('取消全选') : tr('全选（{0}）', sessions.length)}
              </button>
            )}
          </div>
          <div className="max-h-44 space-y-1 overflow-y-auto">
            {sessions.map((s) => (
              <label key={s.sessionDir} className="flex cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={selected.includes(s.sessionDir)}
                  onChange={() => toggle(s.sessionDir)}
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
              </label>
            ))}
            {/* Unreadable conversations stay visible with their reason (#6):
                the user is choosing what to carry over, and a picker that
                shrinks the list silently misstates what the source holds. */}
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
          {unreadable.length > 0 && (
            <p className="mt-1 text-xs text-warn">
              {tr('另有')} {unreadable.length} {tr('条对话无法读取（格式过新、损坏或读取失败），无法选择迁移； 以「全部对话」方式接入时它们仍会随目录整体复制。')}
            </p>
          )}
        </>
      )}
    </div>
  )
}

function ModeCard({
  active,
  icon,
  title,
  description,
  recommended,
  advanced,
  onSelect,
}: {
  active: boolean
  icon: React.ReactNode
  title: string
  description: string
  recommended?: boolean
  advanced?: boolean
  onSelect: () => void
}) {
  return (
    <Card
      interactive
      tone={active ? 'accent' : 'default'}
      className="p-3"
      onClick={onSelect}
    >
      <div className="flex items-center gap-2">
        <span className="text-ink-muted">{icon}</span>
        <h4 className="text-sm font-semibold text-ink">{title}</h4>
        {recommended && <Badge tone="accent">{tr('推荐')}</Badge>}
        {advanced && <Badge tone="neutral">{tr('高级')}</Badge>}
      </div>
      <p className="mt-1 text-xs leading-relaxed text-ink-muted">{description}</p>
    </Card>
  )
}

/* ------------------------------- preview ------------------------------ */

function PreviewStep() {
  const preview = useAdoptionStore((s) => s.preview)
  const previewState = useAdoptionStore((s) => s.previewState)
  const previewError = useAdoptionStore((s) => s.previewError)
  const back = useAdoptionStore((s) => s.back)
  const commit = useAdoptionStore((s) => s.commit)
  const mode = useAdoptionStore((s) => s.mode)

  if (previewState === 'loading') {
    return <Skeleton className="h-[220px]" />
  }
  if (previewState === 'error') {
    return (
      <Card tone="danger" className="p-4">
        <p className="text-sm text-ink">{tr('预览失败：')}{previewError}</p>
        <Button variant="secondary" className="mt-3" onClick={back}>
          {tr('返回修改')}
        </Button>
      </Card>
    )
  }
  if (!preview) return null

  const copy = preview.mode === 'managed-copy'
  return (
    <div className="flex flex-col gap-3">
      <SectionCard title={tr('接入预览')} description={preview.sourceHome}>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <Field label={tr('模式')} value={copy ? tr('复制到 PHL') : tr('原地接入')} />
          <Field label={tr('DSH 版本')} value={preview.detectedVersion ?? tr('未知')} />
          <Field label="Profile" value={preview.profile} />
          <Field label={tr('插件')} value={tr('{0} 个', preview.pluginCount)} />
          <Field
            label={tr('历史对话')}
            value={
              preview.keepsExistingSessions
                ? tr('保持现状（原地）')
                : preview.sessionStrategy === 'none'
                  ? tr('不迁移')
                  : preview.sessionStrategy === 'selected'
                    ? tr('迁移选定的 {0} / {1} 条', preview.selectedSessionCount, preview.sessionCount)
                    : tr('迁移 {0} 条', preview.sessionCount)
            }
          />
          <Field label={tr('预计复制')} value={copy ? formatBytes(preview.copyBytes) : tr('0 B（原地）')} />
        </div>
      </SectionCard>

      {preview.warnings.length > 0 && (
        <Card className="p-3">
          <ul className="flex flex-col gap-1 text-xs text-ink-muted">
            {preview.warnings.map((w, i) => (
              <li key={i} className="flex items-start gap-1.5">
                <AlertTriangle size={12} className="mt-0.5 shrink-0 text-warn" />
                {w}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {mode === 'external' && (
        <div className="flex items-start gap-2 rounded-lg bg-sunken p-2.5 text-xs text-ink-muted">
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn" />
          <span>{tr('原地接入：删除该实例时只从 PHL 移除登记，绝不删除你的 DSH_HOME。')}</span>
        </div>
      )}

      <div className="flex justify-between">
        <Button variant="ghost" onClick={back}>
          <ArrowLeft size={13} />
          {tr('上一步')}
        </Button>
        <Button variant="primary" onClick={() => void commit()}>
          {copy ? tr('复制并接入') : tr('原地接入')}
        </Button>
      </div>
    </div>
  )
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col">
      <span className="text-xs text-ink-faint">{label}</span>
      <span className="text-sm text-ink">{value}</span>
    </div>
  )
}

/* ------------------------------ progress ------------------------------ */

function ProgressStep() {
  const submitting = useAdoptionStore((s) => s.submitting)
  const submitError = useAdoptionStore((s) => s.submitError)
  const progress = useAdoptionStore((s) => s.progress)
  const mode = useAdoptionStore((s) => s.mode)
  const push = useUIStore((s) => s.push)
  const reset = useAdoptionStore((s) => s.reset)

  // A successful commit flips `submitting` off with no error; the store already
  // admitted + reloaded the instance, so leave the flow for the instances list.
  useEffect(() => {
    if (!submitting && !submitError) {
      const t = setTimeout(() => {
        reset()
        push({ name: 'instances' })
      }, 600)
      return () => clearTimeout(t)
    }
  }, [submitting, submitError, reset, push])

  if (submitError) {
    return (
      <Card tone="danger" className="p-4">
        <p className="text-sm text-ink">{tr('接入失败：')}{submitError}</p>
        <p className="mt-1 text-xs text-ink-faint">{tr('已回滚，未留下半个实例。')}</p>
        <Button variant="secondary" className="mt-3" onClick={() => useAdoptionStore.getState().back()}>
          {tr('返回修改')}
        </Button>
      </Card>
    )
  }

  const copy = mode === 'managed-copy'
  return (
    <Card className="p-5">
      <h3 className="text-sm font-semibold text-ink">
        {copy ? tr('正在复制环境到 PHL 实例…') : tr('正在登记原地接入…')}
      </h3>
      <p className="mt-1 text-xs text-ink-muted">
        {copy ? tr('大环境可能需要一会儿；完成后原 DSH 保持不变。') : tr('即将完成。')}
      </p>
      <div className="mt-4">
        <ProgressBar value={submitting ? progress : 1} active={submitting} />
      </div>
    </Card>
  )
}
