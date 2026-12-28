import type { Instance } from '@/types'

export type RefreshEdits = Map<string, Set<keyof Instance>>

/** A disk read may finish after a create, edit or deletion in this root. */
export function mergeInstanceRefresh(
  before: readonly Instance[],
  current: readonly Instance[],
  incoming: readonly Instance[],
  edits: RefreshEdits,
): Instance[] {
  const initial = new Map(before.map((row) => [row.id, row]))
  const remaining = new Map(current.map((row) => [row.id, row]))
  const result: Instance[] = []
  for (const row of incoming) {
    const base = initial.get(row.id)
    const local = remaining.get(row.id)
    const touched = edits.get(row.id)
    remaining.delete(row.id)
    if (!local) {
      // A row present at the start but absent now was deleted locally.
      if (!base) result.push(row)
    } else if (!base) {
      result.push(local)
    } else if (base === local && !touched) {
      result.push(row)
    } else {
      // A pending write can predate the read, or change a field back to
      // its initial value while the read observes an intermediate value.
      const merged = { ...row }
      for (const key of Object.keys(local) as (keyof Instance)[]) {
        if (touched?.has(key) || !Object.is(base[key], local[key])) Object.assign(merged, { [key]: local[key] })
      }
      result.push(merged)
    }
  }
  for (const local of remaining.values()) {
    if (initial.get(local.id) !== local || edits.has(local.id)) result.push(local)
  }
  return result
}
