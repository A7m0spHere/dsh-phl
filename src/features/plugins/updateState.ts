import type { LatestVersionState } from '@/stores/catalogStore'
import parse from 'semver/functions/parse'

/**
 * Pure interpretation of a plugin's update-check state into "what to show" (§M4,
 * building on §R5). Both the Updates-tab count and the per-row display derive
 * from this one function so they can never disagree — previously two copies of
 * the same switch risked drift (a `null` once meant different things to each).
 */
export interface ResolvedUpdate {
  /** The newest version to display, or `undefined` when we don't know one. */
  newest: string | undefined
  /** True ONLY when we KNOW a different, newer version exists. A `checking` /
   *  `error` / `unresolvable` state is never asserted updatable — and, paired
   *  with `newest === undefined`, never asserted "up to date" (§R5). */
  outdated: boolean
}

export function resolveUpdate(opts: {
  /** The plugin's update-check state, or `undefined` if never checked. */
  check?: LatestVersionState
  /** The catalog's static latest release, used only as a pre-check estimate. */
  seedLatest?: string
  /** The version currently installed in this instance. */
  installedVersion: string
  /** Linked plugins (local dev folders) are never updatable. */
  linked: boolean
}): ResolvedUpdate {
  const { check, seedLatest, installedVersion, linked } = opts
  const newest = check?.status === 'resolved' ? check.latest : check ? undefined : seedLatest
  return { newest, outdated: !linked && stableUpdateState(installedVersion, newest) === 'available' }
}

export function stableUpdateState(installed: string, stable?: string): 'available' | 'current' | 'ahead' | 'unknown' {
  const target = stable && parse(stable)
  const current = parse(installed)
  // Match the stable upgrade guard in plugins/matrix.rs. A registry's
  // latest tag can point to a prerelease, which needs an explicit choice.
  if (!target || target.prerelease.length || !current) return 'unknown'
  const order = target.compare(current)
  if (order > 0) return 'available'
  return order === 0 ? 'current' : 'ahead'
}
