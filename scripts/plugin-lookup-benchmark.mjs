// Run with Node 24+. Exercise the same immutable snapshot across lookups.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { catalogPluginForInstall, matchesInstalledPlugin } from '../src/lib/pluginIdentity.ts'

// Linear lookup used in 9906416, retained for comparison.
function linear(catalog, installed) {
  const pkg = installed.registryId?.toLowerCase()
  const known = pkg && catalog.find(p => p.id === pkg && p.source.kind === 'npm')
  return known || catalog.find(p => p.id === installed.pluginId && matchesInstalledPlugin(p, installed))
}

const catalog = Array.from({ length: 500 }, (_, i) => {
  const id = 'pkg-' + String(i).padStart(3, '0')
  return { id, source: i % 2 ? { kind: 'npm', pkg: id } : { kind: 'github', repo: 'phl/' + id } }
})

for (const count of [50, 200]) {
  const installed = Array.from({ length: count }, (_, i) => {
    const { id } = catalog[(i * 137) % 500]
    return { pluginId: id, registryId: id }
  })
  const methods = { linear, indexed: catalogPluginForInstall }
  for (const item of installed) {
    const found = linear(catalog, item)
    assert.ok(found)
    assert.equal(found, catalogPluginForInstall(catalog, item))
  }
  const samples = { linear: [], indexed: [] }
  const repeats = 20
  for (let i = 0; i < 80; i++) {
    for (const key of i % 2 ? ['indexed', 'linear'] : ['linear', 'indexed']) {
      const lookup = methods[key]
      let hits = 0
      const start = performance.now()
      for (let j = 0; j < repeats; j++) {
        for (const item of installed) if (lookup(catalog, item)) hits++
      }
      const ms = (performance.now() - start) / repeats
      assert.equal(hits, count * repeats)
      if (i >= 20) samples[key].push(ms)
    }
  }
  for (const [key, times] of Object.entries(samples)) {
    times.sort((a, b) => a - b)
    console.log(count, key, 'ms p50', times[29].toFixed(4), 'p95', times[56].toFixed(4))
  }
}
