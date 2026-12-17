import type { SessionIndexRow, SessionUsageRow } from '@/lib/desktopSessions'

export const PAGE_SIZE = 25

export function filteredSessions(rows: SessionIndexRow[], names: ReadonlyMap<string, string>, query: string) {
  const q = query.trim().toLowerCase()
  return rows.filter((r) => !q || [names.get(r.instanceId) ?? '', r.project, r.id].some((v) => v.toLowerCase().includes(q)))
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
}

// Allowlist only: even a project, provider, model, or session name can contain personal information.
export function safeSessionSummary(row: SessionIndexRow) {
  return JSON.stringify({ report: 'phl.session-metadata.v1', formatVersion: row.formatVersion, copyAvailableInThisScan: row.canCopy }, null, 2)
}

export function usageRanking(rows: SessionUsageRow[], by: 'instanceId' | 'project' | 'model' | 'dayStartMs') {
  const groups = new Map<string | number | null, { count: number; input: number; output: number }>()
  for (const row of rows) {
    const key = row[by]
    const g = groups.get(key) ?? { count: 0, input: 0, output: 0 }
    g.count += row.calls
    g.input += row.inputTokens
    g.output += row.outputTokens
    groups.set(key, g)
  }
  return [...groups].sort((a, b) => by === 'dayStartMs' ? Number(b[0]) - Number(a[0]) : (b[1].input + b[1].output) - (a[1].input + a[1].output))
}
