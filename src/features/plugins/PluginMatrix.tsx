import { useEffect, useMemo, useState } from 'react'
import { Badge, Button } from '@/components/ui'
import { parseThrownError } from '@/lib/errorCodes'
import { repository } from '@/services'
import { useInstanceStore, useUIStore } from '@/stores'
import { isInstanceLiveForSnapshot, type PluginEngineCompat } from '@/types'

export function PluginMatrix({ pluginId, stableVersion }: { pluginId: string; stableVersion?: string }) {
  const instances = useInstanceStore((s) => s.instances)
  const states = useInstanceStore((s) => s.states)
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [compat, setCompat] = useState<Record<string, PluginEngineCompat>>({})
  const installedIds = useMemo(() => instances
    .filter((instance) => instance.plugins.some((plugin) => plugin.pluginId === pluginId))
    .map((instance) => instance.id), [instances, pluginId])
  const installedKey = installedIds.join('\n')

  useEffect(() => {
    if (!open || !installedKey) return
    let active = true
    setCompat({})
    void Promise.all(installedKey.split('\n').map(async (id) => {
      try {
        const results = await repository.installedPluginCompat(id)
        return [id, results.find((item) => item.pluginId === pluginId)] as const
      } catch { return [id, undefined] as const }
    })).then((results) => {
      if (active) setCompat(Object.fromEntries(results.filter((pair) => pair[1] !== undefined)) as Record<string, PluginEngineCompat>)
    })
    return () => { active = false }
  }, [installedKey, pluginId, open])

  const rows = instances.flatMap((instance) => {
    const plugin = instance.plugins.find((item) => item.pluginId === pluginId)
    if (!plugin) return []
    const live = isInstanceLiveForSnapshot(states[instance.id]?.status ?? 'stopped')
    const protectedPlugin = instance.managementMode === 'external' || plugin.linked || plugin.manageable === false ||
      (plugin.registryId ?? plugin.pluginId).toLowerCase().startsWith('@deepseek-ai/')
    return [{ instance, plugin, live, protectedPlugin }]
  })
  const editable = rows.filter((row) => !row.live && !row.protectedPlugin)
  const targets = editable.filter((row) => selected.includes(row.instance.id))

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
      await repository.togglePluginMatrix(pluginId, changing.map((row) => row.instance.id), enabled)
      const store = useInstanceStore.getState()
      for (const { instance } of changing) {
        const current = store.byId(instance.id)
        if (current) await store.updateInstance(instance.id, {
          plugins: current.plugins.map((plugin) => plugin.pluginId === pluginId ? { ...plugin, enabled } : plugin),
        })
      }
      ui.toast({ kind: 'success', title: action + '完成' })
    } catch (error) {
      ui.toast({ kind: 'error', title: action + '失败', message: parseThrownError(error).message })
    } finally {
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
          </div>}
          <ul className="max-h-72 space-y-1 overflow-y-auto">
            {rows.map(({ instance, plugin, live, protectedPlugin }) => {
              const result = compat[instance.id]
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
                  {result?.verdict === 'incompatible' ? '不兼容' : result?.verdict === 'compatible' ? '兼容' : '兼容性未知'}
                </Badge>
                {stableVersion && stableVersion !== plugin.version && <span className="text-xs text-ink-faint">稳定版 {stableVersion}</span>}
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
