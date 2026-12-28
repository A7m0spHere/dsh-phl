import { useMemo } from 'react'
import { linkedPluginNames } from '@/data/instances'
import { isDesktop } from '@/lib/desktopCore'
import { catalogPluginForInstall, indexInstalledPlugins, installedPluginRowKey, isProtectedPlugin } from '@/lib/pluginIdentity'
import { useCatalogStore } from '@/stores/catalogStore'
import { latestRelease, type Instance } from '@/types'
import { resolveUpdate } from './updateState'

/** Shared by the updates count, installed list and instance detail. */
export function useInstalledPluginRows(instance?: Instance) {
  const catalog = useCatalogStore((s) => s.plugins)
  const latest = useCatalogStore((s) => s.latestVersions)
  const installed = instance?.plugins
  const id = instance?.id
  const external = instance?.managementMode === 'external'
  return useMemo(() => {
    if (!id || !installed) return []
    const select = indexInstalledPlugins(installed, isDesktop)
    return installed.map((row, index) => {
      const meta = catalogPluginForInstall(catalog, row)
      const check = meta ? latest[meta.id] : undefined
      const name = row.displayName ?? meta?.name ?? linkedPluginNames[row.pluginId] ?? row.pluginId
      const key = installedPluginRowKey(id, row)
      const canToggle = !external && !!select(row)
      const update = resolveUpdate({
        check,
        seedLatest: meta ? latestRelease(meta)?.version : undefined,
        installedVersion: row.version,
        linked: !!row.linked,
      })
      return {
        ...row, meta, name, check, canToggle,
        key: canToggle ? key : `${key}-${index}`,
        searchName: name.toLowerCase(),
        newest: update.newest,
        outdated: canToggle && update.outdated && !isProtectedPlugin(row) && meta?.source.kind !== 'tarball',
      }
    })
  }, [id, installed, external, catalog, latest])
}

export type InstalledPluginRow = ReturnType<typeof useInstalledPluginRows>[number]
