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

/** A legacy repo id can also describe a GitHub entry. Prefer the installed package's own id. */
export function catalogPluginForInstall(catalog: Plugin[], installed: InstalledPlugin): Plugin | undefined {
  const pkg = installed.registryId?.toLowerCase()
  const knownPackage = pkg && catalog.find((plugin) => plugin.id === pkg && plugin.source.kind === 'npm')
  return knownPackage ||
    catalog.find((plugin) => plugin.id === installed.pluginId && matchesInstalledPlugin(plugin, installed))
}
