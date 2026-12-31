import { tr } from '@/i18n'
import { useMemo, useState } from 'react'
import { Badge, Button } from '@/components/ui'
import { parseThrownError } from '@/lib/errorCodes'
import { isDesktop } from '@/lib/desktopCore'
import { findInstalledSelection, isProtectedPlugin, matchesInstalledPlugin } from '@/lib/pluginIdentity'
import { repository } from '@/services'
import { useCatalogStore, useInstanceStore, useUIStore } from '@/stores'
import type { PluginInstallResult } from '@/stores/catalogTypes'
import { refreshInstanceRecoveries } from '@/stores/instanceRecovery'
import { isInstanceLiveForSnapshot, type Plugin, type PluginChannelVersion } from '@/types'
import { previewMatrixUpdate } from './matrixPreview'
import { stableUpdateState } from './updateState'

const UPDATE_RESULT_LABELS: Record<PluginInstallResult, string> = {
  get installed() { return tr('更新完成') },
  get 'cleanup-pending'() { return tr('已更新，待清理') },
  get incomplete() { return tr('更新未完成') },
}

export function PluginMatrix({ catalogPlugin, stableRelease }: { catalogPlugin: Plugin; stableRelease?: PluginChannelVersion }) {
  const instances = useInstanceStore((s) => s.instances)
  const states = useInstanceStore((s) => s.states)
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [updatingId, setUpdatingId] = useState<string>()
  const [updateResults, setUpdateResults] = useState<Partial<Record<string, PluginInstallResult>>>({})
  const installed = useMemo(() => instances.flatMap((instance) => {
    const plugin = instance.plugins.find((item) => matchesInstalledPlugin(catalogPlugin, item))
    return plugin ? [{ instance, plugin }] : []
  }), [instances, catalogPlugin])
  const rows = installed.map(({ instance, plugin }) => {
    const live = isInstanceLiveForSnapshot(states[instance.id]?.status ?? 'stopped')
    const protectedPlugin = instance.managementMode === 'external' || isProtectedPlugin(plugin) ||
      !findInstalledSelection(instance.plugins, plugin, isDesktop)
    const update = stableUpdateState(plugin.version, stableRelease?.version)
    const holdReason = update === 'current' ? tr('已是稳定版')
      : update === 'ahead' ? tr('高于稳定版')
      : update === 'unknown' ? tr('版本无法比较')
      : instance.pluginMatrixRecovery || instance.snapshotRecovery ? tr('请先完成恢复') : undefined
    return { instance, plugin, live, protectedPlugin, holdReason }
  })
  const editable = rows.filter((row) => !row.live && !row.protectedPlugin)
  const targets = editable.filter((row) => selected.includes(row.instance.id))
  const canUpdate = targets.some((row) => !row.holdReason)

  const apply = async (enabled: boolean) => {
    const action = enabled ? tr('批量启用') : tr('批量停用')
    const changing = targets.filter(({ plugin }) => plugin.enabled !== enabled)
    if (!changing.length) return
    const ui = useUIStore.getState()
    if (!(await ui.confirm({
      title: action, message: tr('将修改 {0} 个已停止实例中的此插件。', changing.length),
      detail: changing.map((row) => row.instance.name).join('\n'), confirmLabel: action,
    }))) return
    setBusy(true)
    try {
      await repository.togglePluginMatrix(changing.map(({ instance, plugin }) => ({
        instanceId: instance.id, pluginId: plugin.pluginId, registryId: plugin.registryId,
      })), enabled)
      const store = useInstanceStore.getState()
      for (const { instance, plugin } of changing) {
        const current = store.byId(instance.id)
        const selected = current && findInstalledSelection(current.plugins, plugin, isDesktop)
        if (current && selected) await store.updateInstance(instance.id, {
          plugins: current.plugins.map((row) => row === selected ? { ...row, enabled } : row),
        })
      }
      ui.toast({ kind: 'success', title: tr('{0}完成', action) })
    } catch (error) {
      ui.toast({ kind: 'error', title: tr('{0}失败', action), message: parseThrownError(error).message })
      await refreshInstanceRecoveries().catch((err) => console.warn('[phl] instance recovery refresh failed', err))
    } finally {
      setBusy(false)
    }
  }

  const updateSelected = async () => {
    if (!stableRelease || !canUpdate) return
    const ui = useUIStore.getState()
    const { label, version } = stableRelease
    setBusy(true)
    try {
      const { updates, deferredCount, summary, detail } = await previewMatrixUpdate(
        targets, stableRelease, (target, ids) => repository.pluginTargetCompat(target, ids),
      )
      const confirmed = await ui.confirm({
        title: updates.length ? tr('批量更新到') + ' ' + label : tr('本次全部暂缓'),
        message: summary,
        detail,
        confirmLabel: updates.length ? tr('批量更新') : tr('知道了'),
      })
      if (!confirmed || !updates.length) return
      setUpdateResults({})
      const install = useCatalogStore.getState().installPlugin
      let completed = 0
      let cleanupPending = 0
      for (const { instance, plugin } of updates) {
        setUpdatingId(instance.id)
        const result = await install(instance.id, catalogPlugin.id, version, plugin)
        if (result !== 'incomplete') completed += 1
        if (result === 'cleanup-pending') cleanupPending += 1
        setUpdateResults((previous) => ({ ...previous, [instance.id]: result }))
      }
      const failed = updates.length - completed
      ui.toast({
        kind: failed || cleanupPending || deferredCount ? 'warn' : 'success',
        title: tr('批量更新完成'),
        message: tr('{0} 个已更新{1}，{2} 个未完成', completed, cleanupPending ? tr('（{0} 个待清理）', cleanupPending) : '', failed) +
          (deferredCount ? tr('，{0} 个暂缓更新', deferredCount) : ''),
      })
    } finally {
      setUpdatingId(undefined)
      setBusy(false)
    }
  }

  return (
    <details className="mt-4 rounded-lg bg-surface p-4 ring-1 ring-inset ring-line"
      onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium text-ink">{tr('跨实例安装情况 ·')} {rows.length}/{instances.length}</summary>
      {open && (rows.length === 0 ? (
        <p className="mt-2 text-sm text-ink-muted">{tr('暂无实例安装此插件。')}</p>
      ) : (
        <div className="mt-2 space-y-2">
          {!!editable.length && <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" disabled={busy}
              onClick={() => setSelected(targets.length === editable.length ? [] : editable.map((row) => row.instance.id))}>
              {targets.length === editable.length ? tr('取消全选') : tr('选择可修改实例')}
            </Button>
            <Button size="sm" variant="secondary" disabled={busy || !targets.some((row) => !row.plugin.enabled)} onClick={() => void apply(true)}>{tr('批量启用')}</Button>
            <Button size="sm" variant="secondary" disabled={busy || !targets.some((row) => row.plugin.enabled)} onClick={() => void apply(false)}>{tr('批量停用')}</Button>
            {stableRelease && <Button size="sm" variant="secondary" disabled={busy || !canUpdate}
              onClick={() => void updateSelected()}>{tr('批量更新到')} {stableRelease.label}</Button>}
          </div>}
          <ul className="max-h-72 space-y-1 overflow-y-auto">
            {rows.map(({ instance, plugin, live, protectedPlugin, holdReason }) => {
              const updateResult = updateResults[instance.id]
              const canSelect = !live && !protectedPlugin
              return <li key={instance.id} className="flex flex-wrap items-center gap-2 rounded bg-surface-sunken px-2 py-1.5">
                <label className="flex min-w-0 flex-1 basis-32 items-center gap-2">
                  <input type="checkbox" checked={canSelect && selected.includes(instance.id)} disabled={!canSelect || busy}
                    aria-label={tr('选择') + ' ' + instance.name}
                    onChange={(event) => {
                      const checked = event.target.checked
                      setSelected((previous) => checked ? [...previous, instance.id] : previous.filter((id) => id !== instance.id))
                    }} />
                  <span className="break-words text-sm text-ink">{instance.name}</span>
                </label>
                <span className="text-xs text-ink-faint">{plugin.version}</span>
                <Badge tone={plugin.enabled ? 'ok' : 'neutral'}>{plugin.enabled ? tr('启用') : tr('停用')}</Badge>
                {stableRelease && holdReason && <span className="text-xs text-ink-faint">{holdReason}</span>}
                {updatingId === instance.id ? <Badge tone="warn">{tr('更新中')}</Badge>
                  : updateResult && <Badge tone={updateResult === 'installed' ? 'ok' : 'warn'}>
                    {UPDATE_RESULT_LABELS[updateResult]}
                  </Badge>}
                {protectedPlugin && <span className="text-xs text-ink-faint">{tr('只读')}</span>}
                {live && !protectedPlugin && <span className="text-xs text-ink-faint">{tr('停止后可更改')}</span>}
              </li>
            })}
          </ul>
        </div>
      ))}
    </details>
  )
}
