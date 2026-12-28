import assert from 'node:assert/strict'
import test from 'node:test'
import { classify, targetPackages } from './rust-audit.mjs'

const source = 'registry+https://github.com/rust-lang/crates.io-index'
const linux = { name: 'zbus', version: '5.19.0', source }
const shared = { name: 'shared', version: '1.0.0', source }

function metadata(...deps) {
  const packages = [{ name: 'app', version: '1.0.0', source: null }, ...deps]
    .map((pkg, i) => ({ ...pkg, id: String(i) }))
  const nodes = packages.map(({ id }) => ({ id, dependencies: [] }))
  nodes[0].dependencies = nodes.slice(1).map((node) => node.id)
  return { workspace_members: ['0'], packages, resolve: { nodes } }
}

function graph(...deps) {
  return targetPackages(metadata(shared, ...deps))
}

const graphs = { Windows: graph(), macOS: graph(), Linux: graph(linux) }

function audit(...packages) {
  const list = packages.map((pkg) => ({
    package: pkg,
    advisory: { package: pkg.name, id: 'RUSTSEC-2026-0724', title: 'Example' },
    versions: { patched: ['^5.19.1', '>=6.9.0'] },
  }))
  return {
    status: list.length ? 1 : 0,
    data: {
      lockfile: { 'dependency-count': 3 },
      settings: { target_arch: [], target_os: [], severity: null, ignore: [] },
      vulnerabilities: { count: list.length, found: list.length > 0, list },
    },
  }
}

test('仅 Linux 引入的漏洞保留公告、包版本和修复范围', () => {
  const { findings, blocked } = classify(audit(linux), graphs)
  assert.equal(blocked, 0)
  assert.equal(findings[0].warning, true)
  assert.equal(findings[0].id, 'RUSTSEC-2026-0724')
  assert.match(findings[0].detail, /Linux .*zbus 5\.19\.0 .*5\.19\.1/)
})

for (const platform of ['Windows', 'macOS']) {
  test(`同一漏洞进入 ${platform} 依赖图后自动阻断`, () => {
    const result = classify(audit(linux), { ...graphs, [platform]: graph(linux) })
    assert.equal(result.blocked, 1)
    assert.match(result.findings[0].detail, new RegExp(platform))
  })
}

test('混合报告中保留 Linux 警告并阻断共享漏洞，修复后清零', () => {
  const { findings, blocked } = classify(audit(linux, shared), graphs)
  assert.equal(blocked, 1)
  assert.deepEqual(findings.map((item) => item.warning), [true, false])
  assert.deepEqual(classify(audit(), graphs), { findings: [], blocked: 0 })
})

test('不同版本和不同来源都不能借用 Linux 分类，未识别依赖阻断', () => {
  for (const pkg of [{ ...linux, version: '5.18.0' }, { ...linux, source: 'git+https://example.test/zbus' }]) {
    assert.equal(classify(audit(pkg), graphs).blocked, 1)
    assert.equal(classify(audit(linux), { ...graphs, Windows: graph(pkg) }).blocked, 0)
  }
})

test('拒绝异常退出、残缺报告、过滤后的结果和不完整依赖图', () => {
  assert.throws(() => classify({ ...audit(), status: 1 }, graphs))
  assert.throws(() => classify({ ...audit(linux), status: 2 }, graphs))
  const partial = audit(linux)
  partial.data.vulnerabilities.list = []
  assert.throws(() => classify(partial, graphs))
  const filtered = audit()
  filtered.data.settings.ignore.push('RUSTSEC-2026-0724')
  assert.throws(() => classify(filtered, graphs))
  const incomplete = metadata(shared, linux)
  incomplete.resolve.nodes.pop()
  assert.throws(() => targetPackages(incomplete))
  assert.throws(() => classify(audit(linux), { ...graphs, macOS: undefined }))
})
