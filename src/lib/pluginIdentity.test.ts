import { describe, expect, it } from 'vitest'
import { pluginSeed } from '@/data/plugins'
import type { InstalledPlugin, Plugin } from '@/types'
import { catalogPluginForInstall, matchesInstalledPlugin } from './pluginIdentity'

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
})
