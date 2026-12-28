import type { InstalledPlugin, Plugin } from '@/types'

export type InstalledPluginSelection = Pick<InstalledPlugin, 'pluginId' | 'registryId' | 'version'>

export function installedPluginRowKey(instanceId: string, plugin: InstalledPluginSelection): string {
  return JSON.stringify([instanceId, plugin.registryId || null, plugin.pluginId])
}

export function installedPluginConfirmationKey(instanceId: string, plugin: InstalledPluginSelection): string {
  return JSON.stringify([installedPluginRowKey(instanceId, plugin), plugin.version])
}

export function uninstallPluginTransferId(plugin: InstalledPluginSelection): string {
  return `uninstall:${JSON.stringify([plugin.registryId || null, plugin.pluginId])}`
}

// Null marks ambiguous slots. Build the index once when rendering a whole list.
export function indexInstalledPlugins(plugins: readonly InstalledPlugin[], requiresRegistry: boolean) {
  const slots = new Map<string, InstalledPlugin | null>()
  const add = (key: string, row: InstalledPlugin) => slots.set(key, slots.has(key) ? null : row)
  for (const row of plugins) {
    if (row.registryId) add(`registry:${row.registryId}`, row)
    if (!requiresRegistry) add(`preview:${row.pluginId}`, row)
  }
  return (selection: InstalledPluginSelection): InstalledPlugin | undefined => {
    const key = selection.registryId ? `registry:${selection.registryId}` : `preview:${selection.pluginId}`
    const row = slots.get(key)
    if (!row || row.manageable === false || row.pluginId !== selection.pluginId
      || (row.registryId || null) !== (selection.registryId || null)
      || row.version !== selection.version) return undefined
    return row
  }
}

export function findInstalledSelection(
  plugins: readonly InstalledPlugin[],
  selection: InstalledPluginSelection,
  requiresRegistry: boolean,
): InstalledPlugin | undefined {
  return indexInstalledPlugins(plugins, requiresRegistry)(selection)
}

export function findUninstallSelection(
  plugins: readonly InstalledPlugin[],
  selection: InstalledPluginSelection,
  requiresRegistry: boolean,
): InstalledPlugin | undefined {
  const row = findInstalledSelection(plugins, selection, requiresRegistry)
  return row?.linked ? undefined : row
}

/** The desktop stable-update guard excludes local links and DSH-owned packages. */
export function isProtectedPlugin(row: InstalledPlugin): boolean {
  return !!row.linked || row.manageable === false ||
    (row.registryId ?? row.pluginId).toLowerCase().startsWith('@deepseek-ai/')
}

/** npm packages keep their Cordis id even when an older catalog used a repo URL as the plugin id. */
export function matchesInstalledPlugin(plugin: Plugin, installed: InstalledPlugin): boolean {
  if (plugin.source.kind === 'npm' && installed.registryId) {
    return plugin.source.pkg.toLowerCase() === installed.registryId.toLowerCase()
  }
  if (plugin.source.kind === 'github' && installed.registryId) {
    const repoName = plugin.source.repo.split('/').pop()
    return plugin.id === installed.pluginId && repoName === installed.registryId
  }
  return plugin.id === installed.pluginId
}

// The panel, page and version checks all receive the same immutable store
// snapshot. Share its index, allowing superseded catalogs to be collected.
// Keep duplicate ids in source order to preserve the old find() semantics.
const catalogIndexes = new WeakMap<readonly Plugin[], Map<string, Plugin[]>>()

function byId(catalog: readonly Plugin[]) {
  let index = catalogIndexes.get(catalog)
  if (!index) {
    index = new Map<string, Plugin[]>()
    for (const plugin of catalog) {
      const bucket = index.get(plugin.id)
      if (bucket) bucket.push(plugin)
      else index.set(plugin.id, [plugin])
    }
    catalogIndexes.set(catalog, index)
  }
  return index
}

/** A legacy repo id can also describe a GitHub entry. Prefer the installed package's own id. */
export function catalogPluginForInstall(catalog: readonly Plugin[], installed: InstalledPlugin): Plugin | undefined {
  const index = byId(catalog)
  const pkg = installed.registryId?.toLowerCase()
  const knownPackage = pkg && index.get(pkg)?.find((plugin) =>
    plugin.source.kind === 'npm' && matchesInstalledPlugin(plugin, installed))
  return knownPackage ||
    index.get(installed.pluginId)?.find((plugin) => matchesInstalledPlugin(plugin, installed))
}
