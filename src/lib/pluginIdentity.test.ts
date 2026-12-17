import { describe, expect, it } from 'vitest'
import { pluginSeed } from '@/data/plugins'
import type { InstalledPlugin, Plugin } from '@/types'
import { catalogPluginForInstall, findUninstallSelection, installedPluginConfirmationKey, installedPluginRowKey, matchesInstalledPlugin, uninstallPluginTransferId } from './pluginIdentity'

describe('legacy market install identities', () => {
  const repo = '314857493/dsh-vision'
  const route = 'dsh-vision-proxy-route'
  const eyes = 'dsh-vision-free-eyes'
  const oldRoute: InstalledPlugin = { pluginId: repo, registryId: route, version: '1.0.0', enabled: true }
  const routeEntry: Plugin = { ...pluginSeed[0], id: route, source: { kind: 'npm', pkg: route } }
  const eyesEntry: Plugin = { ...pluginSeed[0], id: eyes, source: { kind: 'npm', pkg: eyes } }
  const repoEntry: Plugin = { ...pluginSeed[0], id: repo, source: { kind: 'github', repo } }

  it('matches the installed npm package even when its catalog id used to be the repo', () => {
    expect(catalogPluginForInstall([repoEntry, eyesEntry, routeEntry], oldRoute)).toBe(routeEntry)
    expect(matchesInstalledPlugin(eyesEntry, oldRoute)).toBe(false)
    expect(matchesInstalledPlugin(repoEntry, oldRoute)).toBe(false)
  })

  it('still recognizes a GitHub install using the old repo id', () => {
    expect(catalogPluginForInstall([eyesEntry, routeEntry, repoEntry], {
      ...oldRoute, registryId: 'dsh-vision',
    })).toBe(repoEntry)
  })

  it('keeps first-match order and checks the source when ids collide', () => {
    const alias = { ...repoEntry, id: route }
    const duplicate = { ...routeEntry, name: 'Duplicate' }
    const catalog = [alias, routeEntry, duplicate, repoEntry]
    expect(catalogPluginForInstall(catalog, { ...oldRoute, registryId: route.toUpperCase() })).toBe(routeEntry)
    expect(catalogPluginForInstall(catalog, { ...oldRoute, pluginId: route, registryId: undefined })).toBe(alias)
    expect(catalogPluginForInstall(catalog, { ...oldRoute, registryId: 'another-repo' })).toBeUndefined()
  })

  it('sees catalog refreshes even with unchanged ids and length', () => {
    const refreshed = { ...routeEntry, name: 'Updated' }
    const oldCatalog = [routeEntry]
    expect(catalogPluginForInstall(oldCatalog, oldRoute)).toBe(routeEntry)
    expect(catalogPluginForInstall([refreshed], oldRoute)).toBe(refreshed)
    expect(catalogPluginForInstall(oldCatalog, oldRoute)).toBe(routeEntry)
  })
})


describe('exact installed plugin selection', () => {
  const route: InstalledPlugin = { pluginId: 'team/repo', registryId: 'route', version: '1', enabled: true }
  const eyes: InstalledPlugin = { ...route, registryId: '@scope/eyes' }

  it('scopes row, confirmation, and removal progress to separate install slots', () => {
    expect(installedPluginRowKey('a', route)).not.toBe(installedPluginRowKey('a', eyes))
    expect(installedPluginConfirmationKey('a', eyes)).not.toBe(installedPluginConfirmationKey('b', eyes))
    expect(installedPluginConfirmationKey('a', eyes)).not.toBe(installedPluginConfirmationKey('a', { ...eyes, version: '2' }))
    expect(uninstallPluginTransferId(route)).not.toBe(uninstallPluginTransferId(eyes))
  })

  it('accepts only the selected exact version and refuses an ambiguous slot', () => {
    expect(findUninstallSelection([route, eyes], eyes, true)).toBe(eyes)
    expect(findUninstallSelection([route, eyes], { ...eyes, version: 'other' }, true)).toBeUndefined()
    expect(findUninstallSelection([route, eyes, { ...eyes, pluginId: 'another/alias' }], eyes, true)).toBeUndefined()
    expect(findUninstallSelection([route, { ...eyes, linked: true }], eyes, true)).toBeUndefined()
    expect(findUninstallSelection([route, { ...eyes, manageable: false }], eyes, true)).toBeUndefined()
  })

  it('never derives a native registry ID from the catalogue alias', () => {
    const missing: InstalledPlugin = { ...route, registryId: undefined }
    expect(findUninstallSelection([missing], missing, true)).toBeUndefined()
    expect(findUninstallSelection([missing], missing, false)).toBe(missing)
  })
})
