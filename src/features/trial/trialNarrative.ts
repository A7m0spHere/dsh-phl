import type { ApiBinding, DshVersion, Instance, PluginEngineCompat, Runtime } from '@/types'
import { isVersionInstalled } from '@/types/version'
import { resolveBoundVersion } from '@/lib/instanceVersion'
import type { TrialScope, TrialWorkspace } from '@/lib/desktop'

/**
 * Pure narrative & selection logic for the #23 "试升级 + 环境对比 + 回滚"
 * workflow. Kept free of React/store dependencies so every decision (which
 * instance/version to suggest, how to group plugin compatibility into
 * 已确认 / 未知 / 不兼容, and how to summarize environment changes) is
 * deterministic and unit-tested.
 */

export interface TrialUpgradeCandidate {
  instance: Instance
  currentVersion: DshVersion
  targetVersion: DshVersion
}

export interface PluginCompatBuckets {
  /** Declared `engines.dsh` matches the target version. */
  confirmed: PluginEngineCompat[]
  /** Declared `engines.dsh` rejects the target version. */
  incompatible: PluginEngineCompat[]
  /** Undeclared `engines.dsh`, unparsable range, or unknown verdict. */
  unknown: PluginEngineCompat[]
}

export interface TrialChangeSummary {
  dshFrom: string
  dshTo: string
  dshChanged: boolean
  runtimeFrom: string
  runtimeTo: string
  runtimeChanged: boolean
  apiSource: string
  scopeLabel: string
  workspaceLabel: string
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parseSemver(raw: string): ParsedSemver | null {
  const m = raw.trim().match(SEMVER_RE)
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  }
}

/**
 * Standard semver precedence comparison (`> 0` means `a` is newer than `b`).
 * Falls back to `null` when either side is not valid semver so callers never
 * misclassify arbitrary branch/local names as an "upgrade".
 */
export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch

  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    const aNum = /^\d+$/.test(ai)
    const bNum = /^\d+$/.test(bi)
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi)
      if (diff !== 0) return diff
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1
    } else {
      const diff = ai.localeCompare(bi)
      if (diff !== 0) return diff
    }
  }
  return 0
}

/** Whether an instance can be the source of a trial upgrade (external homes are read-only). */
export function isTrialEligibleInstance(instance: Instance): boolean {
  return instance.managementMode !== 'external'
}

/** Sort managed instances by priority: focused first, then favorite, then most recently run. */
function sortTrialSources(instances: readonly Instance[], focusId: string | null): Instance[] {
  return instances
    .filter(isTrialEligibleInstance)
    .sort((a, b) => {
      if (a.id === focusId && b.id !== focusId) return -1
      if (b.id === focusId && a.id !== focusId) return 1
      if (Boolean(a.favorite) !== Boolean(b.favorite)) return a.favorite ? -1 : 1
      const ta = a.lastRunAt ? Date.parse(a.lastRunAt) : 0
      const tb = b.lastRunAt ? Date.parse(b.lastRunAt) : 0
      if (ta !== tb) return tb - ta
      return Date.parse(b.createdAt) - Date.parse(a.createdAt)
    })
}

/** Default managed instance to pre-pick when the user clicks 「试升级」 from the Instances header. */
export function pickDefaultTrialInstance(
  instances: readonly Instance[],
  focusId: string | null,
): Instance | null {
  return sortTrialSources(instances, focusId)[0] ?? null
}

/**
 * Find the best managed instance that already has a newer *installed* DSH
 * version on disk, so the home banner can offer a one-click trial upgrade
 * without claiming anything about versions that aren't installed yet.
 */
export function pickTrialUpgradeCandidate(
  instances: readonly Instance[],
  versions: readonly DshVersion[],
  focusId: string | null,
): TrialUpgradeCandidate | null {
  const installed = versions
    .filter(isVersionInstalled)
    .filter((v) => !v.pendingPublish)
    .sort((a, b) => {
      const cmp = compareSemver(b.name, a.name)
      if (cmp !== null && cmp !== 0) return cmp
      return b.releasedAt.localeCompare(a.releasedAt)
    })

  if (installed.length < 2) return null

  const sources = sortTrialSources(instances, focusId)
  for (const instance of sources) {
    const current = resolveBoundVersion(versions, instance.versionId)
    if (!current) continue
    const newer = installed.find((v) => {
      if (v.id === current.id) return false
      const cmp = compareSemver(v.name, current.name)
      return cmp !== null && cmp > 0
    })
    if (newer) {
      return { instance, currentVersion: current, targetVersion: newer }
    }
  }
  return null
}

/** Readable Chinese label for an instance's API / config source binding. */
export function apiSourceLabel(api: ApiBinding | null | undefined): string {
  if (!api || api.inheritance === 'none') {
    return '不托管（沿用实例内配置文件）'
  }
  if (api.inheritance === 'default') {
    return api.defaultModel
      ? `继承全局默认（${api.defaultModel.providerName}/${api.defaultModel.model}）`
      : '继承全局默认供应商'
  }
  const count = api.providerIds.length
  return count > 0 ? `自选供应商（${count} 个）` : '自选供应商（未绑定）'
}

/**
 * Group plugin compatibility checks into the three explicit buckets required
 * by #23: 已确认 (confirmed), 未知 (unknown), 不兼容 (incompatible).
 *
 * Plugins without a declared `engines.dsh` range are never treated as
 * compatible — they land in `unknown` so the report stays honest.
 */
export function classifyPluginCompat(items: readonly PluginEngineCompat[]): PluginCompatBuckets {
  const confirmed: PluginEngineCompat[] = []
  const incompatible: PluginEngineCompat[] = []
  const unknown: PluginEngineCompat[] = []

  for (const item of items) {
    if (!item.engineRange) {
      unknown.push(item)
    } else if (item.verdict === 'compatible') {
      confirmed.push(item)
    } else if (item.verdict === 'incompatible') {
      incompatible.push(item)
    } else {
      unknown.push(item)
    }
  }
  return { confirmed, incompatible, unknown }
}

function runtimeDisplay(runtimes: readonly Runtime[], id: string): string {
  const found = runtimes.find((r) => r.id === id)
  return found ? `${found.name} (v${found.version})` : id || '未指定'
}

function versionDisplay(versions: readonly DshVersion[], versionIdOrName: string): string {
  const found = resolveBoundVersion(versions, versionIdOrName)
  if (found) return found.name
  return versionIdOrName.replace(/^dsh-/, '') || '未绑定'
}

/** Build the structured before → after summary shown on the trial result page. */
export function summarizeTrialChanges(params: {
  source: Instance | undefined
  targetVersion: string
  targetRuntimeId: string
  scope: TrialScope
  workspace: TrialWorkspace
  versions: readonly DshVersion[]
  runtimes: readonly Runtime[]
}): TrialChangeSummary {
  const { source, targetVersion, targetRuntimeId, scope, workspace, versions, runtimes } = params
  const dshFrom = source ? versionDisplay(versions, source.versionId) : '未知'
  const dshTo = versionDisplay(versions, targetVersion)
  const runtimeFrom = source ? runtimeDisplay(runtimes, source.runtimeId) : '未知'
  const runtimeTo = runtimeDisplay(runtimes, targetRuntimeId)

  return {
    dshFrom,
    dshTo,
    dshChanged: dshFrom !== dshTo,
    runtimeFrom,
    runtimeTo,
    runtimeChanged: (source?.runtimeId ?? '') !== targetRuntimeId,
    apiSource: apiSourceLabel(source?.api),
    scopeLabel: scope === 'config+sessions' ? '环境配置＋会话' : '仅环境配置（不含会话）',
    workspaceLabel: workspace === 'shared' ? '共用原工作目录' : '新建副本专用空目录',
  }
}
