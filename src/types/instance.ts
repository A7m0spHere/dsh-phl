import type { InstalledPlugin } from './plugin'
import type { ApiBinding, ApiInheritance } from './apiConfig'
import type { PhlErrCode } from '@/lib/errorCodes'

/**
 * The Instance is PHL's first-class citizen. Everything an environment needs
 * to be reproducible hangs off it — version, runtime, plugins, paths, port.
 */
export type InstanceStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error'

/**
 * The statuses at which a snapshot cannot be created or restored: the instance
 * is live, or mid-transition, so its `dsh-home` is being written and the tree
 * is not a stable thing to capture or swap in. This one predicate is the single
 * source of truth for that set — both the store guards (which reject the action
 * with a "先停止实例" toast) and the detail-page controls (which disable the
 * buttons with the same reason before the user commits) read it, so the entry
 * point and the enforcement can never drift to different status lists.
 */
export const isInstanceLiveForSnapshot = (status: InstanceStatus): boolean =>
  status === 'running' || status === 'starting' || status === 'stopping'

/** Ordered phases of a launch; the UI narrates them one by one. */
export type LaunchPhase =
  | 'resolve-version'
  | 'resolve-runtime'
  | 'install-deps'
  | 'prepare-home'
  | 'link-plugins'
  | 'allocate-port'
  | 'spawn'
  | 'await-ready'

export const LAUNCH_PHASES: LaunchPhase[] = [
  'resolve-version',
  'resolve-runtime',
  'install-deps',
  'prepare-home',
  'link-plugins',
  'allocate-port',
  'spawn',
  'await-ready',
]

export const LAUNCH_PHASE_LABEL: Record<LaunchPhase, string> = {
  'resolve-version': '解析 DSH 版本',
  'resolve-runtime': '准备 Node Runtime',
  'install-deps': '安装版本依赖',
  'prepare-home': '挂载 DSH_HOME',
  'link-plugins': '装载插件',
  'allocate-port': '分配端口',
  spawn: '启动 DSH 进程',
  'await-ready': '等待服务就绪',
}

/** Live state while an instance is starting, running or failing. */
export interface InstanceRuntimeState {
  status: InstanceStatus
  safeMode?: boolean
  /** Only necessary when the process uses a port kept out of the instance config. */
  activePort?: number
  phase?: LaunchPhase
  /** 0..1 across the whole launch sequence. */
  progress?: number
  pid?: number
  startedAt?: number
  /** Authenticated `dsh web` URL captured at launch; WebUI links prefer it. */
  webUrl?: string
  error?: { title: string; detail: string; hint?: string; code?: PhlErrCode }
  /**
   * The process died with a non-zero code while we believed it was running.
   * The crash toast is transient; the fact is not — this stays on the card
   * until the next launch replaces the runtime state.
   */
  lastExit?: { code: number | null; at: number; ranFor: number }
  /**
   * The embedded WebUI page reported a failed boot while the DSH process kept
   * running (a plugin never activated — see the `webui` shell probe). Like
   * `lastExit` this outlives its toast until the next launch replaces the
   * runtime state: a bare "running" pill would hide a UI the user cannot
   * actually use. Written by `instanceLifecycleActions`.
   */
  lastWebuiError?: {
    at: number
    headline: string
    /** One human-readable line per plugin that failed to activate. */
    causes: string[]
    /** What the user can do about it. */
    hint: string
    /** Page-error log written by the shell, revealed through the action. */
    logPath: string
    /** The card's original text, verbatim, for post-mortem. */
    detail: string
  }
}

export type InstanceKind = 'production' | 'development' | 'test' | 'sandbox'

/**
 * How PHL relates to an instance's DSH_HOME (development spec §25, schema v2).
 * - `managed-copy`: PHL owns an isolated copy inside the instance directory.
 * - `external`: adopted in place — PHL launches and reads the user's own
 *   DSH_HOME but refuses every destructive write (snapshot restore, plugin
 *   changes, repair, API sync).
 * - `pack-installed`: a copy created by installing a `.phlpack` (P1).
 */
export type ManagementMode = 'managed-copy' | 'external' | 'pack-installed'

/** How the instance came to exist. Pure provenance for display. */
export type InstanceSourceKind = 'created' | 'adopted' | 'phlpack'

/** Adoption provenance recorded at the moment of adoption (display only). */
export interface AdoptedFrom {
  dshHome: string
  detectedVersion?: string | null
  adoptedAt: string
  /** 'copy' | 'external' — mirrors the management mode chosen at adoption. */
  mode: string
}

export interface Instance {
  id: string
  name: string
  /** Short free-text note shown under the name. */
  note?: string
  kind: InstanceKind
  /** Accent hue index 0..5, gives each instance a stable identity colour. */
  hue: number
  versionId: string
  runtimeId: string
  port: number
  /** Auto-assign a free port at launch instead of pinning `port`. */
  autoPort: boolean
  dshHome: string
  workspace: string
  profile: string
  plugins: InstalledPlugin[]
  createdAt: string
  lastRunAt?: string
  /** Cumulative run time in seconds, across all sessions. */
  totalRuntime: number
  /** Bytes on disk for this instance's isolated tree. */
  diskUsage: number
  favorite?: boolean
  /** Environment variables layered on top of the resolved defaults. */
  env: Record<string, string>
  args: string[]
  snapshots: Snapshot[]
  /**
   * Binding to the global API library; null/undefined = manifests from before
   * the feature (treated as unmanaged until the user binds it explicitly).
   */
  api?: ApiBinding | null
  /**
   * Adoption metadata (schema v2). Optional so pre-adoption instances and mock
   * data omit it; the read layer normalises absent to `managed-copy`/`created`.
   * A UI gate keys destructive affordances off `managementMode === 'external'`.
   */
  /**
   * Community-import readiness (CR-06, R3-03); null = no import state.
   * `corruptImport` means the import record is missing or damaged — the
   * backend refuses to launch and the retry card rebuilds the record.
   */
  readiness?: 'needsDependencies' | 'needsCredentials' | 'readyToLaunch' | 'corruptImport' | null
  /**
   * Why the last dependency attempt failed, read from the import record
   * (R4-01). Empty/absent for a healthy instance; shown by the retry card so
   * a failure stays visible after the toast is gone.
   */
  importFailures?: string[]
  pluginMatrixRecovery?: string
  snapshotRecovery?: string
  managementMode?: ManagementMode
  source?: InstanceSourceKind
  /** Absolute external DSH_HOME, present only when `managementMode` is external. */
  externalHome?: string | null
  adoptedFrom?: AdoptedFrom | null
}

export interface Snapshot {
  id: string
  label: string
  createdAt: string
  versionId: string
  runtimeId: string
  pluginCount: number
  size: number
}

export interface InstanceTemplate {
  id: string
  name: string
  description: string
  kind: InstanceKind
  /** Plugin ids seeded into the new instance. */
  plugins: string[]
  /** Hint for the wizard: preferred channel of DSH version. */
  prefer?: 'latest' | 'stable' | 'legacy'
  icon: string
}

/** Draft carried through the create-instance wizard. */
export interface InstanceDraft {
  name: string
  note: string
  kind: InstanceKind
  hue: number
  versionId: string | null
  runtimeId: string | null
  templateId: string | null
  autoPort: boolean
  port: number
  copyFromId?: string | null
  /** Create-time API takeover: 'default' inherits the global library,
   * 'none' leaves the instance to its own DSH config. */
  apiInheritance: ApiInheritance
  /** Template-created drafts carry the source's non-sensitive settings
   * (issue #13); wizard drafts leave both empty. */
  env?: Record<string, string>
  args?: string[]
}
