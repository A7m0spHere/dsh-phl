import type { InstalledPlugin, Plugin } from '@/types'

export function installedPluginKey(plugin: InstalledPlugin): string {
  return plugin.registryId || plugin.pluginId
}

function githubSlug(repo: string): string {
  return repo.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase()
}

export function matchesInstalledPlugin(plugin: Plugin, installed: InstalledPlugin): boolean {
  const source = installed.source
  if (source && source.kind !== plugin.source.kind) return false
  if (plugin.source.kind === 'npm' && installed.registryId) {
    return plugin.source.pkg.toLowerCase() === installed.registryId.toLowerCase()
  }
  if (plugin.source.kind === 'github') {
    const repo = githubSlug(plugin.source.repo)
    if (source?.kind === 'github') return repo === githubSlug(source.repo)
    const registryId = installed.registryId?.toLowerCase()
    return repo === githubSlug(installed.pluginId) && (!registryId || repo.split('/').pop() === registryId)
  }
  return plugin.id === installed.pluginId.toLowerCase()
}

/** Older npm markers use the repository slug as their catalog id. */
export function catalogPluginForInstall(catalog: Plugin[], installed: InstalledPlugin): Plugin | undefined {
  const pkg = installed.registryId?.toLowerCase()
  const knownPackage = pkg && catalog.find((plugin) => plugin.id === pkg && matchesInstalledPlugin(plugin, installed))
  return knownPackage || catalog.find((plugin) => matchesInstalledPlugin(plugin, installed))
}
