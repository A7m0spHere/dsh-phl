import type { InstalledPlugin, Plugin } from '@/types'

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
  const knownPackage = pkg && index.get(pkg)?.find((plugin) => plugin.source.kind === 'npm')
  return knownPackage ||
    index.get(installed.pluginId)?.find((plugin) => matchesInstalledPlugin(plugin, installed))
}
