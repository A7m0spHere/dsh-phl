import type {
  DshVersion,
  InstalledPlugin,
  Instance,
  InstanceDraft,
  InstanceTemplate,
  LaunchPhase,
  OfficialDesktopInfo,
  Plugin,
  PluginCatalogSource,
  PluginChannelVersion,
  PluginRequirements,
  PluginMatrixTarget,
  ProcessSample,
  Runtime,
  Snapshot,
} from '@/types'
import type { RuntimeConversionOutcome, RuntimeConversionPreview } from '@/lib/desktopRuntimes'
import type { PhlErrCode } from '@/lib/errorCodes'
import type { EnvironmentDiff, EnvironmentFacts } from '@/lib/desktopEnvironment'
import type { TrialOutcome, TrialPreview, TrialRequest } from '@/lib/desktopTrial'
/**
 * Everything the UI is allowed to know about where data comes from.
 *
 * Phase 1 binds this to `mockRepository`. Phase 2+ binds the exact same
 * surface to PHL Core over Tauri IPC; no page or store should need to change.
 */

export interface LaunchContext {
  version: DshVersion | undefined
  runtime: Runtime | undefined
  safeMode?: boolean
  /** Ports currently held by other running instances. */
  portsInUse: Map<number, string>
}

export interface LaunchProgress {
  phase: LaunchPhase
  /** 0..1 across the whole launch. */
  progress: number
  /** Human-readable detail for the current phase, e.g. a plugin name. */
  detail?: string
}

export interface LaunchOutcome {
  pid: number
  port: number
  /** Authenticated `dsh web` URL; the bare host:port fails DSH's auth. */
  webUrl?: string
}

export class LaunchError extends Error {
  constructor(
    public title: string,
    public detail: string,
    public hint?: string,
    public code?: PhlErrCode,
  ) {
    super(title)
    this.name = 'LaunchError'
  }
}

export class Cancelled extends Error {
  constructor() {
    super('cancelled')
    this.name = 'Cancelled'
  }
}

/**
 * The scan of **locally installed** versions/runtimes failed. This is not
 * "nothing is installed": silently returning an empty list would make every
 * installed item look installable and invite a reinstall over a live
 * directory. Repositories throw this so the store keeps its last trusted
 * state and surfaces a retryable error instead.
 */
export class InstalledScanError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error && cause.message ? cause.message : String(cause))
    this.name = 'InstalledScanError'
  }
}

/**
 * The launch was cancelled or timed out, but the backend could **not**
 * confirm the DSH process exited, so it kept the instance registered (R3).
 * Surfacing this as a distinct error — rather than a plain `Cancelled` — lets
 * the store present the instance as running with a retryable stop entry
 * instead of a stranded failed start. The backend tracks the real pid, so
 * stop-by-instance-id still terminates it.
 */
export class KeptRunningError extends Error {
  constructor(
    public pid: number,
    public port: number,
    public detail: string,
  ) {
    super(detail)
    this.name = 'KeptRunningError'
  }
}

let transferSeq = 0

/**
 * A transfer id that is unique to one attempt.
 *
 * The id only has to correlate a cancel with the transfer it belongs to, and
 * making it unique closes a nasty failure mode: a cancel that loses the race
 * and arrives just after the transfer finished used to register a cancel flag
 * under a *stable* id, which then aborted the next install of the same
 * plugin or version instantly — repeatably, until the app was restarted.
 */
export function newTransferId(prefix: string): string {
  transferSeq += 1
  return `${prefix}#${transferSeq}`
}

export interface TransferProgress {
  /**
   * 0..1, and **optional**: `preparing` and `verifying` are unit variants on
   * the Rust side and carry no numbers at all. They are typed optional so a
   * consumer has to decide what to show instead of silently rendering
   * `undefined` into a progress bar.
   */
  progress?: number
  bytesDone?: number
  bytesPerSec?: number
  detail?: string
  /**
   * Stage words arrive exactly as the Rust backends serialize them — the
   * progress enums carry `#[serde(rename_all = "camelCase")]`, so the npm
   * dependency stage is `installingDeps` on the wire (the old frontend
   * switch looked for kebab `installing-deps` and silently fell through to
   * "verifying" — the frozen 97% bar). `installing-deps` remains in the union
   * for the browser mock. `extracting` / `installingDeps` are the version
   * pipeline (tar unpack, then npm materialising the version's own deps);
   * plugins use `preparing` / `installing` / `committing` so the UI can label
   * the stages precisely.
   */
  stage:
    | 'preparing'
    | 'downloading'
    | 'extracting'
    | 'verifying'
    | 'installing-deps'
    | 'installingDeps'
    | 'installing'
    | 'committing'
}

/** Progress of a local tree copy (snapshot create / clone). */
export interface CopyProgress {
  /** 0..1 */
  progress: number
  bytesDone: number
  bytesTotal: number
}

export interface CreateProgress {
  step: 'create' | 'environment' | 'configure' | 'plugins' | 'done'
  progress: number
  detail?: string
}

/**
 * Where a plugin catalog actually came from. The Rust side walks from the
 * configured source down the fallback list; the market surfaces this so a
 * stale mirror — or an offline cache replay — can never masquerade as the
 * live catalog.
 */
export interface PluginCatalogOrigin {
  /** The base URL that served the catalog, or `'cache'` for an offline replay. */
  servedFrom: string
  /** The configured source failed and a fallback served this list. */
  usedFallback: boolean
  /** Every online source failed; the list is the last cached fetch. */
  fromCache: boolean
  /** The registry's own `updated` stamp (YYYY-MM-DD), when present. */
  updated: string | null
  sources?: PluginCatalogSource[]
}

export interface PluginCatalog {
  plugins: Plugin[]
  /** The live registry was unreachable; `plugins` comes from cache/bundle. */
  offline?: boolean
  error?: string
  /** Provenance of this fetch — desktop catalogs only, absent in the mock. */
  origin?: PluginCatalogOrigin
}

export interface PhlRepository {
  enrichModelMetadata: (args: import('@/types').ModelMetadataRequest) => Promise<import('@/types').ModelMetadataBatch>
  listInstances(): Promise<Instance[]>
  recoverInstanceTransactions(instanceId: string): Promise<Instance[]>
  listVersions(): Promise<DshVersion[]>
  listRuntimes(): Promise<Runtime[]>
  /**
   * The plugin catalog degrades gracefully instead of failing hard: when the
   * configured registry source fails the walk continues down the fallback
   * list, and when every online source fails the repository serves the last
   * cached fetch. `origin` says which of these happened (mirror / cache /
   * freshness stamp); `offline` marks the dead-page case where even the
   * cache was missing.
   */
  listPlugins(): Promise<PluginCatalog>
  listTemplates(): Promise<InstanceTemplate[]>

  createInstance(
    draft: InstanceDraft,
    template: InstanceTemplate | undefined,
    onProgress: (p: CreateProgress) => void,
    signal: AbortSignal,
  ): Promise<Instance>

  cloneInstance(source: Instance, name: string, port: number): Promise<Instance>
  deleteInstance(id: string): Promise<void>

  /**
   * Copies the instance's `dsh-home` (profile, plugins, cordis config) into a
   * restorable snapshot. Workspace and logs are deliberately excluded — a
   * snapshot makes the environment reproducible, it does not back up data.
   */
  createSnapshot(
    instance: Instance,
    onProgress: (p: CopyProgress) => void,
    signal: AbortSignal,
  ): Promise<Snapshot>

  /**
   * Copies the snapshot's `dsh-home` back over the live one. The snapshot
   * itself survives, so the same point can be restored repeatedly.
   * Progress and cancellation mirror `createSnapshot`: the copy is the long
   * cancellable leg; once the swap starts the backend runs it to completion.
   */
  restoreSnapshot(
    instance: Instance,
    snapshotId: string,
    onProgress: (p: CopyProgress) => void,
    signal: AbortSignal,
    restoreBindings?: boolean,
  ): Promise<Instance>

  deleteSnapshot(instance: Instance, snapshotId: string): Promise<void>

  /**
   * Persists edits to an instance's configuration — name, port, env, args,
   * favourite. Separate from `createInstance` because the store mutates
   * instances in place and every one of those edits has to reach disk; before
   * this existed they lived only in memory and vanished on restart.
   */
  saveInstance(instance: Instance, expectedBindings: Pick<Instance, 'versionId' | 'runtimeId'>): Promise<void>

  /**
   * Bytes on disk for one instance's tree. Measured on demand rather than
   * returned by `listInstances`: walking a tree with `node_modules` in it is
   * far too slow to do on every list, and only the storage view needs it.
   */
  measureDiskUsage(instance: Instance): Promise<number>

  /**
   * Directories under `instances/` that carry no manifest — interrupted
   * creates, and plugin trees written before instances were real. They are
   * invisible to the rest of the app, so the storage view is the only place
   * the space can be reclaimed.
   */
  listOrphanInstanceDirs(): Promise<{ name: string; size: number }[]>
  removeOrphanInstanceDir(name: string): Promise<void>

  launch(
    instance: Instance,
    ctx: LaunchContext,
    onProgress: (p: LaunchProgress) => void,
    signal: AbortSignal,
  ): Promise<LaunchOutcome>

  stop(instance: Instance, signal: AbortSignal): Promise<void>

  sampleProcesses(): Promise<ProcessSample[]>

  installVersion(
    version: DshVersion,
    onProgress: (p: TransferProgress) => void,
    signal: AbortSignal,
  ): Promise<void>

  removeVersion(id: string): Promise<void>

  installRuntime(
    runtime: Runtime,
    onProgress: (p: TransferProgress) => void,
    signal: AbortSignal,
  ): Promise<void>

  removeRuntime(id: string): Promise<void>

  /** Every release of one Node major line, newest first (patch expander). */
  listRuntimeVersions(major: number): Promise<Runtime[]>

  /** Read-only preview of converting a legacy `node-<major>` binding. */
  previewRuntimeConversion(instanceId: string): Promise<RuntimeConversionPreview | null>

  /** Converts one instance's legacy binding to a precise runtime object. */
  convertRuntimeBinding(
    instanceId: string,
    onProgress: (p: TransferProgress) => void,
    signal: AbortSignal,
  ): Promise<RuntimeConversionOutcome>

  /** Read-only environment snapshot of one instance. */
  inspectEnvironment(instanceId: string): Promise<EnvironmentFacts | null>

  /** Read-only diff of two instances' environments. */
  compareEnvironments(leftId: string, rightId: string): Promise<EnvironmentDiff | null>

  /** Retriable phase B for a community-pack instance stuck at needsDependencies. */
  preparePackDependencies(
    instanceId: string,
    onProgress: (p: TransferProgress) => void,
    signal: AbortSignal,
  ): Promise<{ readiness: string; dependenciesInstalled: number; dependencyFailures: string[] } | null>

  /** Read-only trial-upgrade plan: what a copy would carry and need. */
  previewTrial(req: TrialRequest): Promise<TrialPreview | null>

  /** Creates the trial copy; cancellable, commit = staging rename. */
  createTrial(
    req: TrialRequest,
    onProgress: (p: { progress: number; bytesDone: number; bytesTotal: number }) => void,
    signal: AbortSignal,
  ): Promise<TrialOutcome | null>

  /**
   * The one-page upgrade report for a trial copy (issue #8): evidence-backed
   * WebUI verdict, redacted heuristic error lines, per-plugin engines.dsh
   * verdicts and commit-time carry-overs. Persists into the copy's own
   * directory. `null` = browser mode (no real copy to report on).
   */
  trialUpgradeReport(instanceId: string, bootFailed?: boolean): Promise<import('@/lib/desktop').TrialUpgradeReport | null>

  /**
   * Downloads and installs a plugin into the instance's profile: resolve the
   * tarball (npm packument / direct / GitHub), verify its integrity, unpack
   * into `node_modules` and register it in `cordis.patch.yml`.
   * Resolves with the concrete version that landed on disk, and the id it was
   * registered under — the caller records that so later enable/uninstall
   * calls need neither the catalog nor a second derivation of the same id.
   */
  installPlugin(
    plugin: Plugin,
    instance: Instance,
    onProgress: (p: TransferProgress) => void,
    signal: AbortSignal,
    requestedVersion?: string,
    expectedInstalledVersion?: string,
  ): Promise<{
    version: string
    registryId?: string
    enabled?: boolean
    cleanupWarning?: string
    trust?: import('@/types').PluginTrust
    /** The package's engines.dsh claim vs this DSH (issue #10) — consumed
     *  by the install success toast. */
    engineCompat?: import('@/types').PluginEngineCompat
  }>

  /**
   * Flags the plugin disabled/enabled in the profile's `cordis.patch.yml`.
   *
   * Takes the *installed* record rather than the catalog entry: the catalog
   * is empty whenever the registry is unreachable, and gating a disk write on
   * it turned enable/disable into a silent no-op that still reported success.
   */
  setPluginEnabled(
    instance: Instance,
    installed: InstalledPlugin,
    enabled: boolean,
  ): Promise<void>

  /** Removes the package from `node_modules` and its registry entry. */
  uninstallPlugin(instance: Instance, installed: InstalledPlugin): Promise<void>

  /**
   * Newest published version for an installed plugin, or `null` when it
   * cannot be determined (e.g. a GitHub-source plugin). Drives the
   * updates tab without hammering npm for the whole catalog.
   */
  latestPluginVersion(plugin: Plugin): Promise<string | null>
  listPluginChannels(plugin: Plugin): Promise<PluginChannelVersion[]>
  togglePluginMatrix(targets: PluginMatrixTarget[], enabled: boolean): Promise<void>

  /**
   * Per-plugin `engines.dsh` verdicts (issue #10) for one instance's
   * installed plugins, evaluated backend-side against the instance's bound
   * DSH version. Read-only; never writes or gates anything. The array may be
   * empty (browser mode), and every entry is honest about "unknown" —
   * undeclared, unparsable or unbound never masquerade as "incompatible".
   */
  installedPluginCompat(instanceId: string): Promise<import('@/types').PluginEngineCompat[]>

  pluginTargetCompat(target: PluginRequirements, instanceIds: string[]): Promise<Record<string, import('@/types').PluginTargetCompat>>

  /**
   * Read-only plugin-environment diagnosis (issue #9): what cordis declares
   * vs what sits in node_modules vs the PHL markers vs the install
   * transaction journal. `managed: false` for external instances — findings
   * still come, repairs never run on them.
   */
  pluginHealthCheck(instanceId: string): Promise<import('@/lib/desktop').PluginHealthReport>

  /**
   * Runs ONLY the user-chosen safe repairs (transaction recovery /
   * conflict disable — the backend refuses anything else) and answers with
   * a FRESH report showing the post-repair truth.
   */
  pluginHealthRepair(
    instanceId: string,
    actions: string[],
  ): Promise<import('@/lib/desktop').PluginHealthReport & { installedPlugins?: InstalledPlugin[] }>

  /**
   * The official DeepSeek Harness desktop app, seen as a machine singleton
   * PHL helps operate (planning input 2026-09-29 §8): one install per
   * machine, owned by its own installer/updater. Read-only operations on the
   * user's real daily environment — nothing is written, nothing cached.
   *
   * `null` means the repository has no official-desktop support (browser
   * mode): the card shows a desktop-only notice instead of pretending. A
   * live probe failure arrives as a status `unknown` info, not `null` —
   * "cannot determine" and "no such feature" must stay distinguishable.
   */
  officialDesktop(): Promise<OfficialDesktopInfo | null>

  /**
   * Launches the official app detached, untouched (no env injection, no
   * flags). Rejects with a readable reason — not installed / already
   * running / spawn failure — rather than resolving as a no-op.
   */
  launchOfficialDesktop(): Promise<void>

  /**
   * Asks the official app to quit. `force=false` sends the polite request
   * (WM_CLOSE / SIGTERM) and waits out the app's own quit-inspection;
   * `still_running` hands the decision to the user, who confirms before
   * `force=true` ends it hard.
   */
  quitOfficialDesktop(force: boolean): Promise<'exited' | 'still_running'>
}
