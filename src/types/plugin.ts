import { tr } from '@/i18n'
/**
 * Plugins belong to an Instance, never to the machine. The catalog below is
 * the *registry* view; per-instance installs are recorded on the Instance.
 *
 * The registry view mirrors the real DSH community catalog
 * (awesome-dsh-plugin `plugins.json`): entries carry an npm package or a
 * GitHub repo, bilingual summaries, and popularity counters. Version data
 * only exists once an install has been resolved against npm.
 */

/**
 * Category taxonomy follows the real registry's 23 keys. Seeds only use a
 * subset; the adapter passes unknown keys through as `dev` fallback.
 */
export type PluginCategory =
  | 'agi'
  | 'ui'
  | 'usage'
  | 'theme'
  | 'model'
  | 'identity'
  | 'session'
  | 'memory'
  | 'tools'
  | 'wsl'
  | 'browser'
  | 'vision'
  | 'voice'
  | 'docs'
  | 'skill'
  | 'workflow'
  | 'git'
  | 'notify'
  | 'dev'
  | 'security'
  | 'remote'
  | 'market'
  | 'fun'

export const PLUGIN_CATEGORIES: PluginCategory[] = [
  'agi',
  'ui',
  'usage',
  'theme',
  'model',
  'identity',
  'session',
  'memory',
  'tools',
  'wsl',
  'browser',
  'vision',
  'voice',
  'docs',
  'skill',
  'workflow',
  'git',
  'notify',
  'dev',
  'security',
  'remote',
  'market',
  'fun',
]

export const PLUGIN_CATEGORY_LABELS: Record<PluginCategory, string> = {
  get agi() { return tr('智能体') },
  get ui() { return tr('界面') },
  get usage() { return tr('用量') },
  get theme() { return tr('主题') },
  get model() { return tr('模型接入') },
  get identity() { return tr('身份') },
  get session() { return tr('会话') },
  get memory() { return tr('记忆') },
  get tools() { return tr('工具') },
  wsl: 'WSL',
  get browser() { return tr('浏览器') },
  get vision() { return tr('视觉') },
  get voice() { return tr('语音') },
  get docs() { return tr('文档') },
  get skill() { return tr('技能') },
  get workflow() { return tr('工作流') },
  git: 'Git',
  get notify() { return tr('通知') },
  get dev() { return tr('开发') },
  get security() { return tr('安全') },
  get remote() { return tr('远程') },
  get market() { return tr('市场') },
  get fun() { return tr('趣味') },
}

/**
 * Where the bits come from, in the real ecosystem's priority order:
 * a repo-verified npm package beats an author-built tarball, which beats
 * pulling the GitHub repo source.
 */
export type PluginSource =
  | { kind: 'npm'; pkg: string }
  | { kind: 'tarball'; url: string; integrity?: string }
  | { kind: 'github'; repo: string; path?: string }

export interface PluginRelease {
  version: string
  publishedAt: string
  /** Overrides `Plugin.source` when a release ships from somewhere else. */
  source?: PluginSource
  /** Tarball size in bytes when known (npm HEAD / registry metadata). */
  size?: number
  /** DSH version ids this release is verified against. */
  compatible: string[]
  /** DSH version ids known to break. */
  incompatible?: string[]
}

/**
 * The package's own `engines.dsh` claim evaluated against ONE concrete DSH
 * version (issue #10). Mirrors the Rust `PluginEngineCompat`. When
 * `engineRange` is null the field is undeclared. This is a static
 * declaration only. Actual plugin loading is decided by DSH.
 */
export interface PluginEngineCompat {
  pluginId: string
  registryId: string
  installedVersion: string
  engineRange: string | null
  verdict: 'compatible' | 'incompatible' | 'unknown'
  reason: string
}

export type PluginTargetCompat = Pick<PluginEngineCompat, 'verdict' | 'reason'>

export interface PluginCatalogSource {
  name: string
  state: 'live' | 'cache' | 'unavailable'
  count: number
}

/** Raw release metadata for the backend's per-instance update guard. */
export interface PluginRequirements {
  name?: string | null
  version?: string | null
  engines?: unknown
  peerDependencies?: unknown
}

export interface PluginChannelVersion {
  channel: 'stable' | 'beta' | 'alpha'
  version: string
  label: string
  dshRange?: string | null
  requirements?: PluginRequirements | null
}

export interface PluginMatrixTarget {
  instanceId: string
  pluginId: string
  registryId?: string
}

export interface Plugin {
  id: string
  catalogs?: string[]
  name: string
  author: string
  category: PluginCategory
  summary: string
  /** English summary from the registry's bilingual description. */
  summaryEn?: string
  repoUrl?: string
  screenshots?: string[]
  /** Newest release, first element of `releases`. Real registry entries
   *  carry a single rolling release; the version resolves at install time. */
  releases: PluginRelease[]
  /** How this plugin is fetched when installed. */
  source: PluginSource
  official?: boolean
  downloads: number
  stars?: number
  addedAt?: string
}

/** A plugin as installed inside one Instance. */
export interface InstalledPlugin {
  pluginId: string
  version: string
  enabled: boolean
  /** Optional name exported by a DSH bundle's own package.json metadata. */
  displayName?: string
  /**
   * The id this plugin is registered under in `cordis.patch.yml` — the npm
   * package name, or the repo name for GitHub sources.
   *
   * Recorded at install time and read back from disk, rather than re-derived
   * from the catalog entry: enabling and uninstalling must keep working when
   * the registry is unreachable, and deriving it separately in TypeScript and
   * Rust gave two implementations that could disagree.
   */
  registryId?: string
  /** Local, unpublished plugin being developed against this instance. */
  linked?: boolean
  /** False when PHL only inventories a native DSH bundle; DSH owns its controls. */
  manageable?: boolean
  /**
   * Install-time trust level, read back from the install record (T-107):
   * `verified` = npm exact version with a matching registry integrity,
   * `pinned` = checksummed tarball or GitHub commit SHA, `unverified` =
   * moving target (HEAD / no checksum). `unknown` = installed before the
   * field existed.
   */
  trust?: PluginTrust
}

/**
 * The four install-time trust levels T-107 records (see `InstalledPlugin`
 * above). Shared between the on-disk read-back and the install outcome the
 * Rust command returns, so the optimistic patch after an install carries
 * exactly what the disk will later confirm.
 */
export type PluginTrust = 'verified' | 'pinned' | 'unverified' | 'unknown'

/**
 * Install lifecycle for one (instance, plugin) pair. Kept in the store's
 * transfer map rather than on `Plugin` because the same plugin can be
 * installing into several instances at once.
 */
export type PluginInstallState =
  | { kind: 'available' }
  | { kind: 'queued' }
  | { kind: 'preparing' }
  | { kind: 'downloading'; progress: number; bytesDone: number; bytesPerSec: number }
  | { kind: 'verifying' }
  | { kind: 'installing'; progress: number }
  | { kind: 'failed'; reason: string }

export const latestRelease = (p: Plugin) => p.releases[0]
