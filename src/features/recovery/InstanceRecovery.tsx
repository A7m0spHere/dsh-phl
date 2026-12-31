import { tr } from '@/i18n'
import { useEffect, useId, useRef, useState } from 'react'
import { Button, Notice, Select, Tooltip } from '@/components/ui'
import { PluginHealthFindings } from '@/features/plugins/PluginHealthFindings'
import { PLUGIN_REPAIR_LABELS, type PluginRepairAction } from '@/features/plugins/health'
import { repairPluginHealth } from '@/features/plugins/repairHealth'
import { isDesktop, revealPath, type PluginHealthReport } from '@/lib/desktop'
import { parseThrownError } from '@/lib/errorCodes'
import { formatDateTime } from '@/lib/format'
import { repository } from '@/services'
import { useInstanceStore, useSettingsStore, useUIStore, useViewStore } from '@/stores'
import { isInstanceLiveForSnapshot, type DshVersion, type Instance, type InstanceRuntimeState, type Runtime } from '@/types'
import { makeRecoveryReport, type RecoveryFailure } from './diagnosticReport'
import { confirmRestoreSnapshot } from './restoreSnapshot'

type WebuiFailure = Extract<RecoveryFailure, { kind: 'webui' }>

function failureFor(state: InstanceRuntimeState, retained: WebuiFailure | null): RecoveryFailure | null {
  if (state.status === 'error' && state.error) return { kind: 'launch', state, error: state.error }
  if (state.status === 'running' && state.lastWebuiError) {
    return { kind: 'webui', safeMode: state.safeMode === true, error: state.lastWebuiError }
  }
  if (state.status === 'stopped') {
    return state.lastExit ? { kind: 'exit', exit: state.lastExit } : retained
  }
  return null
}

export function InstanceRecovery({ instance, state, version, runtime, onSafeStart, onDismiss }: {
  instance: Instance
  state: InstanceRuntimeState
  version: DshVersion | null
  runtime?: Runtime
  onSafeStart: () => Promise<void>
  onDismiss: () => void
}) {
  const snapshotOp = useInstanceStore((s) => s.snapshotOps[instance.id])
  const deletingSnapshots = useInstanceStore((s) => s.deletingSnapshots)
  const snapshotField = useId()
  const scanId = useRef(0)
  const [retained, setRetained] = useState<WebuiFailure | null>(null)
  const [health, setHealth] = useState<PluginHealthReport | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [repairLabel, setRepairLabel] = useState<string | null>(null)
  const [snapshotId, setSnapshotId] = useState('')
  const [preview, setPreview] = useState<string | null>(null)

  useEffect(() => {
    if (state.status !== 'starting') return
    scanId.current += 1
    setRetained(null)
    setHealth(null)
    setChecking(false)
    setCheckError(null)
    setRepairLabel(null)
    setPreview(null)
  }, [state.status])

  const failure = failureFor(state, retained)
  if (!failure) return null

  const { id, snapshots } = instance
  const push = useUIStore.getState().push
  const live = isInstanceLiveForSnapshot(state.status)
  const managed = instance.managementMode !== 'external'
  const snapshot = snapshots.find((item) => item.id === snapshotId) ?? snapshots[0]
  const bindingChanged = snapshot && (snapshot.versionId !== instance.versionId || snapshot.runtimeId !== instance.runtimeId)
  const canRestore = snapshot && !live && !checking && !snapshotOp && !deletingSnapshots[`${id}:${snapshot.id}`]
  const canSafeStart = isDesktop && !state.safeMode && instance.profile === 'web' &&
    version?.state.kind === 'installed' && runtime?.state.kind === 'installed'
  const failureTitle = failure.kind === 'exit' ? tr('DSH 进程异常退出') : failure.kind === 'webui'
    ? failure.error.headline : failure.state.safeMode ? tr('安全模式启动失败 · {0}', failure.error.title) : failure.error.title

  const scan = async (repair?: PluginRepairAction) => {
    const current = ++scanId.current
    setChecking(true)
    setCheckError(null)
    setRepairLabel(null)
    try {
      const report = repair ? await repairPluginHealth(id, [repair]) : await repository.pluginHealthCheck(id)
      if (scanId.current !== current) return
      setHealth(report)
      if (repair) setRepairLabel(PLUGIN_REPAIR_LABELS[repair])
    } catch (err) {
      if (scanId.current !== current) return
      setHealth(null)
      setCheckError(tr('{0}失败。{1}', repair ? tr('插件修复') : tr('插件检查'), parseThrownError(err).message))
    } finally {
      if (scanId.current === current) setChecking(false)
    }
  }

  const openPlugins = () => {
    const view = useViewStore.getState()
    view.setPluginScope(id)
    view.setPluginTab('installed')
    view.setPluginQuery('')
    push({ name: 'plugins' })
  }

  const stopForRecovery = async () => {
    if (failure.kind === 'webui' && await useInstanceStore.getState().stop(id)) setRetained(failure)
  }

  const copyReport = async () => {
    const text = makeRecoveryReport(instance, failure, health)
    try {
      await navigator.clipboard.writeText(text)
      setPreview(null)
      useUIStore.getState().toast({ kind: 'success', title: tr('已复制脱敏诊断') })
    } catch {
      setPreview(text)
    }
  }

  const restore = async (includeBindings: boolean) => {
    if (!canRestore || !snapshot) return
    if (await confirmRestoreSnapshot(id, snapshot, includeBindings)) {
      setHealth(null)
      setCheckError(null)
      setRepairLabel(null)
    }
  }

  const openLogs = async () => {
    const root = useSettingsStore.getState().root
    const path = failure.kind === 'webui' ? failure.error.logPath : [root, 'instances', id, 'logs'].join('/')
    try {
      await revealPath(path)
    } catch (err) {
      useUIStore.getState().toast({ kind: 'error', title: tr('无法打开日志'), message: parseThrownError(err).message })
    }
  }

  return (
    <Notice tone="danger" title={failureTitle} className="mb-4">
      {failure.kind === 'exit' && <p>{tr('退出码')} {failure.exit.code ?? tr('未知')}{tr('。可检查插件或查看启动日志。')}</p>}
      {failure.kind !== 'exit' && (
        <>
          {failure.kind === 'webui' && failure.error.causes.length > 0 && (
            <ul className="list-disc space-y-1 pl-4">
              {failure.error.causes.map((cause, index) => <li key={index} className="break-words">{cause}</li>)}
            </ul>
          )}
          <p>{failure.error.hint}</p>
          <details className="mt-1 break-words">
            <summary className="cursor-pointer">{tr('查看本地错误详情')}</summary>
            <p className="mt-1 whitespace-pre-wrap">{failure.error.detail || tr('没有可用的错误详情。')}</p>
          </details>
        </>
      )}

      <div className="mt-2.5 flex flex-wrap gap-2">
        {canSafeStart && (
          <Tooltip content={tr('使用临时设置和工作目录，仅加载 DSH 随包组件')}>
            <Button size="sm" variant="secondary" onClick={() => void onSafeStart()}>
              {live ? tr('停止并以安全模式启动') : tr('以安全模式启动')}
            </Button>
          </Tooltip>
        )}
        {(!version || version.state.kind !== 'installed') && (
          <Button size="sm" variant="secondary" onClick={() => push({ name: 'versions' })}>{tr('去安装 DSH')}</Button>
        )}
        {(!runtime || runtime.state.kind !== 'installed') && (
          <Button size="sm" variant="secondary" onClick={() => push({ name: 'runtimes' })}>{tr('去安装 Node')}</Button>
        )}
        {isDesktop && (
          <Button size="sm" variant="secondary" disabled={checking || !!snapshotOp} onClick={() => void scan()}>
            {checking ? tr('检查中…') : tr('检查插件')}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={openPlugins}>{tr('打开插件页')}</Button>
        {isDesktop && <Button size="sm" variant="ghost" onClick={() => void openLogs()}>{tr('查看本地日志')}</Button>}
        <Button size="sm" variant="ghost" onClick={() => void copyReport()}>{tr('复制脱敏诊断')}</Button>
        {live && failure.kind === 'webui' && (
          <Button size="sm" variant="ghost" disabled={checking} onClick={() => void stopForRecovery()}>{tr('停止后继续救援')}</Button>
        )}
        {failure.kind === 'launch' && (
          <Button size="sm" variant="ghost" onClick={onDismiss}>{tr('忽略')}</Button>
        )}
      </div>

      {managed && (
        <div className="mt-3 flex flex-wrap items-end gap-2 border-t border-line/60 pt-2.5">
          {snapshot && (
            <>
              <div className="min-w-0 flex-1 basis-56">
                <label className="block text-sm font-medium text-ink" htmlFor={snapshotField}>{tr('可用快照')}</label>
                <Select id={snapshotField} className="mt-1 w-full" value={snapshot.id} disabled={live || !!snapshotOp}
                  onChange={(e) => setSnapshotId(e.target.value)}>
                  {snapshots.map((item) => (
                    <option key={item.id} value={item.id}>{item.label} · {formatDateTime(item.createdAt)}</option>
                  ))}
                </Select>
              </div>
              <Button size="sm" variant="secondary"
                disabled={!canRestore} onClick={() => void restore(false)}>
                {snapshotOp === 'restore' ? tr('正在还原…') : tr('还原快照')}
              </Button>
              {bindingChanged && (
                <Button size="sm" variant="secondary" disabled={!canRestore} onClick={() => void restore(true)}>
                  {tr('回滚版本与环境')}
                </Button>
              )}
            </>
          )}
          <Button size="sm" variant="ghost" disabled={live || checking || !!snapshotOp}
            onClick={() => void useInstanceStore.getState().createSnapshot(id)}>
            {snapshotOp === 'create' ? tr('正在创建…') : tr('创建当前快照')}
          </Button>
          {!snapshot && <p className="text-sm text-ink-faint">{tr('暂无可还原快照。')}</p>}
          {live && <p className="w-full text-sm text-ink-faint">{tr('停止实例后可操作快照。')}</p>}
        </div>
      )}

      {checkError && <p role="alert" className="mt-2 break-words text-sm text-danger">{checkError}</p>}
      {repairLabel && <p role="status" className="mt-2 text-sm text-ink-muted">{tr('已执行「')}{repairLabel}{tr('」，下方是重新检查的结果。')}</p>}
      {health && (
        <div className="mt-2.5 border-t border-line/60 pt-2.5">
          <PluginHealthFindings report={health} busy={checking || !!snapshotOp} live={live} onRepair={(action) => void scan(action)} />
        </div>
      )}
      {preview && (
        <label className="mt-2 block">
          {tr('剪贴板不可用，可手动复制下方诊断。')}
          <textarea className="mt-1 min-h-28 w-full rounded bg-surface p-2 text-ink" value={preview} readOnly />
        </label>
      )}
    </Notice>
  )
}
