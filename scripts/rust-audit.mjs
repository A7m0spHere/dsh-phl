import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Keep these in sync with the distribution targets in README.md.
const targets = {
  Windows: 'x86_64-pc-windows-msvc',
  macOS: 'aarch64-apple-darwin',
  Linux: 'x86_64-unknown-linux-gnu',
}

function cargo(args) {
  const result = spawnSync('cargo', args, {
    cwd: new URL('../src-tauri/', import.meta.url),
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0 && !(args[0] === 'audit' && result.status === 1)) {
    throw new Error(`cargo ${args[0]} 运行失败 (${result.signal ?? result.status})`)
  }
  return { status: result.status, data: JSON.parse(result.stdout) }
}

// cargo-audit's OS filter uses advisory metadata. It can't tell whether a
// transitive crate is actually included by a target-specific Cargo.toml edge.
function identity(pkg) {
  if (!pkg.name || !pkg.version || !Object.hasOwn(pkg, 'source')) throw new Error('依赖标识不完整')
  return JSON.stringify([pkg.name, pkg.version, pkg.source])
}

export function targetPackages(metadata) {
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]))
  const nodes = new Set(metadata.resolve.nodes.map((node) => node.id))
  if (!metadata.workspace_members.length || !metadata.workspace_members.every((id) => nodes.has(id))
    || nodes.size <= metadata.workspace_members.length
    || metadata.resolve.nodes.some((node) => node.dependencies.some((id) => !nodes.has(id)))) {
    throw new Error('Cargo 依赖图缺少工作区成员或依赖')
  }
  return new Set([...nodes].map((id) => identity(packages.get(id))))
}

export function classify({ status, data }, graphs) {
  const { settings, vulnerabilities: { count, found, list } } = data
  // Exit 1 can also mean an operational error. Accept it only alongside a
  // consistent vulnerability report from an unfiltered full-lockfile audit.
  if (!Array.isArray(list) || count !== list.length || found !== (count > 0)
    || status !== (found ? 1 : 0) || !(data.lockfile['dependency-count'] > 0)
    || settings.ignore.length || settings.target_os.length || settings.target_arch.length
    || settings.severity !== null) {
    throw new Error('cargo audit 报告不完整、经过过滤或与退出码不符')
  }
  const findings = list.map(({ package: pkg, advisory, versions }) => {
    if (!advisory.id || !advisory.title || advisory.package !== pkg.name) throw new Error('漏洞公告与依赖不匹配')
    const key = identity(pkg)
    const platforms = Object.keys(targets).filter((name) => graphs[name].has(key))
    const warning = platforms.length === 1 && platforms[0] === 'Linux'
    const scope = platforms.join(' / ') || '未能确定平台'
    const patched = versions.patched.join(' 或 ') || '暂无修复版本'
    const detail = `${scope} · ${pkg.name} ${pkg.version} · 修复版本 ${patched}`
    return { warning, detail, id: advisory.id, title: advisory.title }
  })
  const blocked = findings.filter((item) => !item.warning).length
  return { findings, blocked }
}

// Escape workflow-command data before emitting advisory titles.
function escapeCommand(text) {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

function main() {
  const audit = cargo(['audit', '--file', 'Cargo.lock', '--json'])
  const graphs = {}
  const summary = ['## RustSec 依赖审计', '']
  for (const [name, target] of Object.entries(targets)) {
    const { data } = cargo(['metadata', '--locked', '--all-features', '--format-version', '1', '--filter-platform', target])
    graphs[name] = targetPackages(data)
    summary.push(`- ${name} (${target}) · ${graphs[name].size} 个包`)
  }
  const { findings, blocked } = classify(audit, graphs)
  const warnings = Object.values(audit.data.warnings).reduce((sum, items) => sum + items.length, 0)
  summary.push('', `阻断 ${blocked} 项，Linux 单独跟踪 ${findings.length - blocked} 项，另有 ${warnings} 条一般警告（详见日志）。`, '')
  for (const { warning, detail, id, title } of findings) {
    const url = `https://rustsec.org/advisories/${encodeURIComponent(id)}.html`
    const level = warning ? 'warning' : 'error'
    const message = escapeCommand(`${id} · ${detail} · ${title} · ${url}`)
    console.log(`::${level} file=src-tauri/Cargo.lock::${message}`)
    summary.push(`- **${warning ? '跟踪' : '阻断'}** [${id}](${url}) · ${detail}`)
  }
  for (const [kind, entries] of Object.entries(audit.data.warnings)) {
    for (const { package: pkg, advisory } of entries) {
      console.log(`[${kind}] ${pkg.name} ${pkg.version}`, advisory ? escapeCommand(`${advisory.id} ${advisory.title}`) : '')
    }
  }
  const markdown = summary.join('\n') + '\n'
  console.log(markdown)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown)
  if (blocked) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
