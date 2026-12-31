import { tr } from '@/i18n'
import type { DshVersion, InstanceDraft, Runtime } from '@/types'
import { MIN_WEB_PORT } from './ports'
import { nodeVerdict, runtimeConflict } from './nodeCompatibility'
import { isRuntimeInstallable, isVersionInstallable } from '@/types'

/**
 * The wizard's default DSH version, seeded once the catalog is available.
 *
 * Order: the instance being cloned (that binding is the whole point of cloning,
 * even when the version is GitHub-only — the clone then surfaces the same
 * blocking notice the source instance has), then the newest *installed*
 * version, then the newest installable one.
 *
 * A GitHub-only row is skipped in that last step on purpose: npm carries no
 * package for it, so preselecting it would open the wizard on a choice that
 * blocks submission (2026-09-10 review #17). `undefined` means there is nothing
 * to preselect — the version section then reports an empty choice instead of
 * pretending one was made.
 */
export function pickDefaultVersion(
  versions: readonly DshVersion[],
  sourceVersionId?: string | null,
): DshVersion | undefined {
  return (
    versions.find((v) => !!sourceVersionId && v.id === sourceVersionId) ??
    versions.find((v) => v.state.kind === 'installed' && !v.legacy) ??
    versions.find((v) => !v.pendingPublish)
  )
}

/** Prefer an existing compatible Node, then a downloadable LTS build. */
export function pickDefaultRuntime(
  runtimes: readonly Runtime[],
  version: DshVersion,
  preferredId?: string | null,
): Runtime | undefined {
  const options = runtimes
    .filter((runtime) => !runtime.legacy && (runtime.state.kind === 'installed' || isRuntimeInstallable(runtime)))
    .map((runtime) => ({ runtime, verdict: nodeVerdict(runtime, version) }))
    .filter(({ verdict }) => verdict !== 'mismatch')
  return options.sort((a, b) =>
    Number(b.verdict === 'match') - Number(a.verdict === 'match') ||
    Number(b.runtime.id === preferredId) - Number(a.runtime.id === preferredId) ||
    Number(b.runtime.state.kind === 'installed') - Number(a.runtime.state.kind === 'installed') ||
    Number(b.runtime.lts) - Number(a.runtime.lts) ||
    b.runtime.version.localeCompare(a.runtime.version, undefined, { numeric: true }),
  )[0]?.runtime
}

export function isRuntimeCompatible(runtime: Runtime, version: DshVersion): boolean {
  return nodeVerdict(runtime, version) !== 'mismatch'
}

/** A first-run recommendation must have both a usable release and a Node. */
export function pickSetupVersion(
  versions: readonly DshVersion[],
  runtimes: readonly Runtime[],
): DshVersion | undefined {
  const candidates = versions
    .filter((version) => !version.pendingPublish && !version.legacy)
    .filter((version) => version.state.kind === 'installed' || isVersionInstallable(version))
    .filter((version) => !!pickDefaultRuntime(runtimes, version))
    .sort((a, b) => b.releasedAt.localeCompare(a.releasedAt))
  return candidates.find((version) => version.state.kind === 'installed') ??
    candidates.find((version) => version.channel === 'stable') ??
    candidates.find((version) => version.channel !== 'nightly') ?? candidates[0]
}

export interface DraftIssues {
  name?: string
  version?: string
  runtime?: string
  port?: string
}

/**
 * `version` is the selected catalog row, resolved by the caller. A GitHub-only
 * release (`pendingPublish`) blocks submission rather than merely warning:
 * npm carries no package for it, so creating the instance would produce one
 * that cannot start (2026-09-10 review #17). It is a parameter — not something
 * this function looks up — so every caller has to hand the catalog row in.
 */
export function draftIssues(
  draft: InstanceDraft,
  takenNames: string[],
  version?: DshVersion | null,
  runtime?: Runtime | null,
): DraftIssues {
  const issues: DraftIssues = {}
  if (!draft.name.trim()) issues.name = tr('请填写实例名称')
  else if (takenNames.includes(draft.name.trim())) issues.name = tr('已存在同名实例')
  if (!draft.versionId) issues.version = tr('请选择一个 DSH 版本')
  else if (version?.pendingPublish)
    issues.version = tr('{0} 仅在 GitHub 发布，安装包尚未上架 npm', version.name)
  const conflict = runtimeConflict(runtime, version)
  if (!draft.runtimeId) issues.runtime = tr('请选择一个 Node Runtime')
  else if (conflict) issues.runtime = conflict
  if (!draft.autoPort && (!Number.isInteger(draft.port) || draft.port < MIN_WEB_PORT || draft.port > 65535))
    issues.port = tr('端口需要是 {0} – 65535 之间的整数', MIN_WEB_PORT)
  return issues
}
