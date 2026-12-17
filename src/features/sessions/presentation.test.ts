import { describe, expect, it } from 'vitest'
import { filteredSessions, safeSessionSummary, usageRanking } from './presentation'
import type { SessionIndexRow, SessionUsageRow } from '@/lib/desktopSessions'

const first: SessionIndexRow = {
  instanceId: 'opaque-instance', project: 'private-project', sessionDir: 'private-directory',
  id: 'private-session', createdAtMs: 1000, formatVersion: 4, canCopy: false,
}

describe('local session presentation', () => {
  it('finds a session by its display instance and does not mutate backing rows', () => {
    const rows = [first, { ...first, id: 'newer', createdAtMs: 2000 }]
    expect(filteredSessions(rows, new Map([[first.instanceId, 'Studio']]), 'studio').map((row) => row.id)).toEqual(['newer', first.id])
    expect(rows[0]).toBe(first)
    expect(filteredSessions(rows, new Map(), 'missing')).toEqual([])
  })
  it('uses a fixed export allowlist with no project or session identifiers', () => {
    const output = safeSessionSummary(first)
    expect(JSON.parse(output)).toEqual({ report: 'phl.session-metadata.v1', formatVersion: 4, copyAvailableInThisScan: false })
    expect(output).not.toMatch(/private|opaque|1000/)
  })
  it('sums logged assistant messages and preserves unknown models apart from known providers', () => {
    const row: SessionUsageRow = {
      instanceId: first.instanceId, project: first.project, provider: 'provider', model: null,
      dayStartMs: 0, calls: 1, inputTokens: 9, outputTokens: 3,
      cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null,
    }
    expect(usageRanking([row, {...row, model: 'known', inputTokens: 18}], 'model')).toEqual([
      ['known', {count: 1, input: 18, output: 3}], [null, {count: 1, input: 9, output: 3}],
    ])
  })
})
