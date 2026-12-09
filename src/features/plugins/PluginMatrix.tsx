import { useEffect, useMemo, useState } from 'react'
import { Badge, Button } from '@/components/ui'
import { parseThrownError } from '@/lib/errorCodes'
import { matchesInstalledPlugin } from '@/lib/pluginIdentity'
import { repository } from '@/services'
import { useCatalogStore, useInstanceStore, useUIStore } from '@/stores'
import type { PluginInstallResult } from '@/stores/catalogTypes'
import { refreshInstanceRecoveries } from '@/stores/instanceRecovery'
import { isInstanceLiveForSnapshot, type Plugin, type PluginChannelVersion, type PluginEngineCompat, type PluginTargetCompat } from '@/types'
import { stableUpdateState } from './updateState'

const UPDATE_RESULT_LABELS: Record<PluginInstallResult, string> = {
  installed: '更新完成',
  'cleanup-pending': '已更新，待清理',
  incomplete: '更新未完成',
}

const COMPAT_LABELS: Record<PluginTargetCompat['verdict'], string> = {
  compatible: '兼容',
  incompatible: '不兼容',
  unknown: '兼容性未知',
}

export function PluginMatrix({ catalogPlugin, stableRelease }: { catalogPlugin: Plugin; stableRelease?: PluginChannelVersion }) {
  const instances = useInstanceStore((s) => s.instances)
  const states = useInstanceStore((s) => s.states)
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [updatingId, setUpdatingId] = useState<string>()
  const [updateResults, setUpdateResults] = useState<Partial<Record<string, PluginInstallResult>>>({})
  const [compat, setCompat] = useState<Record<string, PluginEngineCompat>>({})
  const [targetChecks, setTargetChecks] = useState<{ range: string; byVersion: Record<string, PluginTargetCompat> }>()
  const dshRange = stableRelease?.dshRange?.trim()
  const installed = useMemo(() => instances.flatMap((instance) => {
    const plugin = instance.plugins.find((item) => matchesInstalledPlugin(catalogPlugin, item))
    return plugin ? [{ instance, plugin }] : []
  }), [instances, catalogPlugin])
  const versionIds = useMemo(() => [...new Set(installed.map(({ instance }) => instance.versionId))], [installed])

  useEffect(() => {
    if (!open || !installed.length) return
    let active = true
    setCompat({})
    void Promise.all(installed.map(async ({ instance: { id }, plugin }) => {
      try {
        const results = await repository.installedPluginCompat(id)
        return [id, results.find((item) => plugin.registryId ? item.registryId === plugin.registryId : item.pluginId === plugin.pluginId)] as const
      } catch { return [id, undefined] as const }
    })).then((results) => {
      if (active) setCompat(Object.fromEntries(results.filter((pair) => pair[1] !== undefined)) as Record<string, PluginEngineCompat>)
    })
    return () => { active = false }
  }, [installed, open])

  useEffect(() => {
    if (!open || !dshRange || !versionIds.length) return
    let active = true
    void repository.pluginTargetCompat(dshRange, versionIds).then((byVersion) => {
      if (active) setTargetChecks({ range: dshRange, byVersion })
    }, (error) => {
      if (!active) return
      const reason = parseThrownError(error).message
      setTargetChecks({ range: dshRange, byVersion: Object.fromEntries(versionIds.map((id) => [
        id, { verdict: 'unknown', reason },
      ])) })
    })
    return () => { active = false }
  }, [dshRange, open, versionIds])

  const rows = installed.map(({ instance, plugin }) => {
    const live = isInstanceLiveForSnapshot(states[instance.id]?.status ?? 'stopped')
    const protectedPlugin = instance.managementMode === 'external' || plugin.linked || plugin.manageable === false ||
      (plugin.registryId ?? plugin.pluginId).toLowerCase().startsWith('@deepseek-ai/')
    const update = stableUpdateState(plugin.version, stableRelease?.version)
    const targetCompat = targetChecks?.range === dshRange
      ? targetChecks?.byVersion[instance.versionId]
      : undefined
    return { instance, plugin, live, protectedPlugin, update, targetCompat, checkingTarget: !!dshRange && !targetCompat }
  })
  const editable = rows.filter((row) => !row.live && !row.protectedPlugin)
  const targets = editable.filter((row) => selected.includes(row.instance.id))
  const candidates = targets.filter(({ instance, update }) =>
    update === 'available' && !instance.pluginMatrixRecovery && !instance.snapshotRecovery)
  const updates = candidates.filter((row) => row.targetCompat?.verdict !== 'incompatible')
  const skipped = candidates.filter((row) => row.targetCompat?.verdict === 'incompatible')
  const checkingTargets = candidates.some((row) => row.checkingTarget)

  const apply = async (enabled: boolean) => {
    const action = enabled ? '批量启用' : '批量停用'
    const changing = targets.filter(({ plugin }) => plugin.enabled !== enabled)
    if (!changing.length) return
    const ui = useUIStore.getState()
    if (!(await ui.confirm({
      title: action, message: '将修改 ' + changing.length + ' 个已停止实例中的此插件。',
      detail: changing.map((row) => row.instance.name).join('\n'), confirmLabel: action,
    }))) return
    setBusy(true)
    try {
      await repository.togglePluginMatrix(changing.map(({ instance, plugin }) => ({
        instanceId: instance.id, pluginId: plugin.pluginId, registryId: plugin.registryId,
      })), enabled)
      const store = useInstanceStore.getState()
      for (const { instance } of changing) {
        const current = store.byId(instance.id)
        if (current) await store.updateInstance(instance.id, {
          plugins: current.plugins.map((plugin) => matchesInstalledPlugin(catalogPlugin, plugin) ? { ...plugin, enabled } : plugin),
        })
      }
      ui.toast({ kind: 'success', title: action + '完成' })
    } catch (error) {
      ui.toast({ kind: 'error', title: action + '失败', message: parseThrownError(error).message })
      await refreshInstanceRecoveries().catch((err) => console.warn('[phl] instance recovery refresh failed', err))
    } finally {
      setBusy(false)
    }
  }

  const updateSelected = async () => {
    if (!stableRelease || !updates.length || checkingTargets) return
    const ui = useUIStore.getState()
    const { label, version } = stableRelease
    setBusy(true)
    try {
      if (!(await ui.confirm({
        title: '批量更新到 ' + label,
        message: '将逐个实例保存恢复快照后更新。每个实例独立提交，并保留插件的启停状态。' +
          (dshRange ? ' 该版本要求 DSH ' + dshRange + '。' : '') +
          (skipped.length ? ` 跳过 ${skipped.length} 个与目标版本不兼容的实例。` : ''),
        detail: [
          ...updates.map(({ instance, plugin, targetCompat }) =>
            `${instance.name}  ${plugin.version} → ${label} · ${COMPAT_LABELS[targetCompat?.verdict ?? 'unknown']}`),
          ...skipped.map(({ instance }) => `${instance.name} · 目标版本不兼容，已跳过`),
        ].join('\n'),
        confirmLabel: '批量更新',
      }))) return
      setUpdateResults({})
      const install = useCatalogStore.getState().installPlugin
      let completed = 0
      let cleanupPending = 0
      for (const { instance, plugin } of updates) {
        setUpdatingId(instance.id)
        const result = await install(instance.id, catalogPlugin.id, version, plugin.version)
        if (result !== 'incomplete') completed += 1
        if (result === 'cleanup-pending') cleanupPending += 1
        setUpdateResults((previous) => ({ ...previous, [instance.id]: result }))
      }
      const failed = updates.length - completed
      ui.toast({
        kind: failed || cleanupPending || skipped.length ? 'warn' : 'success',
        title: '批量更新完成',
        message: `${completed} 个已更新${cleanupPending ? `（${cleanupPending} 个待清理）` : ''}，${failed} 个未完成` +
          (skipped.length ? `，${skipped.length} 个不兼容已跳过` : ''),
      })
    } finally {
      setUpdatingId(undefined)
      setBusy(false)
    }
  }

  return (
    <details className="mt-4 rounded-lg bg-surface p-4 ring-1 ring-inset ring-line"
      onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium text-ink">跨实例安装情况 · {rows.length}/{instances.length}</summary>
      {open && (rows.length === 0 ? (
        <p className="mt-2 text-sm text-ink-muted">暂无实例安装此插件。</p>
      ) : (
        <div className="mt-2 space-y-2">
          {!!editable.length && <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" disabled={busy}
              onClick={() => setSelected(targets.length === editable.length ? [] : editable.map((row) => row.instance.id))}>
              {targets.length === editable.length ? '取消全选' : '选择可修改实例'}
            </Button>
            <Button size="sm" variant="secondary" disabled={busy || !targets.some((row) => !row.plugin.enabled)} onClick={() => void apply(true)}>批量启用</Button>
            <Button size="sm" variant="secondary" disabled={busy || !targets.some((row) => row.plugin.enabled)} onClick={() => void apply(false)}>批量停用</Button>
            {stableRelease && <Button size="sm" variant="secondary" disabled={busy || !updates.length || checkingTargets}
              onClick={() => void updateSelected()}>批量更新到 {stableRelease.label}</Button>}
          </div>}
          <ul className="max-h-72 space-y-1 overflow-y-auto">
            {rows.map(({ instance, plugin, live, protectedPlugin, update, targetCompat, checkingTarget }) => {
              const result = compat[instance.id]
              const updateResult = updateResults[instance.id]
              const canSelect = !live && !protectedPlugin
              return <li key={instance.id} className="flex flex-wrap items-center gap-2 rounded bg-surface-sunken px-2 py-1.5">
                <label className="flex min-w-0 flex-1 basis-32 items-center gap-2">
                  <input type="checkbox" checked={canSelect && selected.includes(instance.id)} disabled={!canSelect || busy}
                    aria-label={'选择 ' + instance.name}
                    onChange={(event) => {
                      const checked = event.target.checked
                      setSelected((previous) => checked ? [...previous, instance.id] : previous.filter((id) => id !== instance.id))
                    }} />
                  <span className="break-words text-sm text-ink">{instance.name}</span>
                </label>
                <span className="text-xs text-ink-faint">{plugin.version}</span>
                <Badge tone={plugin.enabled ? 'ok' : 'neutral'}>{plugin.enabled ? '启用' : '停用'}</Badge>
                <Badge tone={result?.verdict === 'incompatible' ? 'warn' : result?.verdict === 'compatible' ? 'ok' : 'neutral'}>
                  已装版本{COMPAT_LABELS[result?.verdict ?? 'unknown']}
                </Badge>
                {stableRelease && update === 'available' && (
                  <span title={targetCompat?.reason}>
                    <Badge tone={targetCompat?.verdict === 'incompatible' ? 'warn' : 'neutral'}>
                      目标 {stableRelease.label} · {checkingTarget ? '核对兼容性中' : COMPAT_LABELS[targetCompat?.verdict ?? 'unknown']}
                    </Badge>
                  </span>
                )}
                {stableRelease && update === 'current' && <span className="text-xs text-ink-faint">已是稳定版</span>}
                {stableRelease && update === 'ahead' && <span className="text-xs text-ink-faint">高于稳定版</span>}
                {stableRelease && update === 'unknown' && <span className="text-xs text-ink-faint">版本无法比较</span>}
                {updatingId === instance.id ? <Badge tone="warn">更新中</Badge>
                  : updateResult && <Badge tone={updateResult === 'installed' ? 'ok' : 'warn'}>
                    {UPDATE_RESULT_LABELS[updateResult]}
                  </Badge>}
                {update === 'available' && (instance.snapshotRecovery || instance.pluginMatrixRecovery) &&
                  <span className="text-xs text-ink-faint">恢复后可更新</span>}
                {protectedPlugin && <span className="text-xs text-ink-faint">只读</span>}
                {live && !protectedPlugin && <span className="text-xs text-ink-faint">停止后可更改</span>}
              </li>
            })}
          </ul>
        </div>
      ))}
    </details>
  )
}
