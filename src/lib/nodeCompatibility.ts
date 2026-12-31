import { tr } from '@/i18n'
import Range from 'semver/classes/range'
import valid from 'semver/functions/valid'
import type { DshVersion, Runtime } from '@/types'

export type NodeVerdict = 'match' | 'mismatch' | 'unknown'

/** Catalog guidance only. Rust checks the actual binary again at execution time. */
export function nodeVerdict(runtime: Runtime, version: DshVersion): NodeVerdict {
  const range = version.nodeRange?.trim()
  if (!range) {
    // Older catalogs and the browser preview only have major-version hints.
    if (!version.requiresNode?.length || !runtime.major) return 'unknown'
    return version.requiresNode.includes(runtime.major) ? 'match' : 'mismatch'
  }
  const exact = valid(runtime.version)
  if (!exact) return 'unknown'
  try {
    return new Range(range).test(exact) ? 'match' : 'mismatch'
  } catch {
    // Malformed declarations cannot justify blocking a user or falling back
    // to approximate major hints.
    return 'unknown'
  }
}

export function nodeRequirement(version: DshVersion): string {
  return version.nodeRange?.trim() || version.requiresNode?.join(' / ') || tr('要求未验证')
}

export function runtimeConflict(
  runtime?: Runtime | null,
  version?: DshVersion | null,
): string | undefined {
  if (!version || !runtime || nodeVerdict(runtime, version) !== 'mismatch') return
  return tr('DSH {0} 要求 Node {1}，当前为 Node {2}。', version.name, nodeRequirement(version), runtime.version)
}
