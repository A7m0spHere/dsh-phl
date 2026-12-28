import type { Instance } from '@/types'

/** A disk read may finish after a create, edit or deletion in this root. */
export function mergeInstanceRefresh(
  before: readonly Instance[],
  current: readonly Instance[],
  incoming: readonly Instance[],
  saving: ReadonlySet<string>,
): Instance[] {
  const initial = new Map(before.map((row) => [row.id, row]))
  const remaining = new Map(current.map((row) => [row.id, row]))
  const result: Instance[] = []
  for (const row of incoming) {
    const base = initial.get(row.id)
    const local = remaining.get(row.id)
    remaining.delete(row.id)
    if (!local) {
      // A row present at the start but absent now was deleted locally.
      if (!base) result.push(row)
    } else if (!base || saving.has(row.id)) {
      // Newly admitted, or already optimistic before the read began.
      result.push(local)
    } else if (base === local) {
      result.push(row)
    } else {
      // Keep concurrent edits without hiding unrelated disk changes.
      const merged = { ...row }
      for (const key of Object.keys(local) as (keyof Instance)[]) {
        if (!Object.is(base[key], local[key])) Object.assign(merged, { [key]: local[key] })
      }
      result.push(merged)
    }
  }
  for (const local of remaining.values()) {
    if (initial.get(local.id) !== local || saving.has(local.id)) result.push(local)
  }
  return result
}
