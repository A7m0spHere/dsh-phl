import { describe, expect, it, vi } from 'vitest'
import { previewMatrixUpdate } from './matrixPreview'
import type { PluginChannelVersion } from '@/types'

const release: PluginChannelVersion = {
  label: '2.0.0', version: '2.0.0', channel: 'stable',
  requirements: { name: 'x', version: '2.0.0', engines: { dsh: '^9' } },
}
const targets = ['a', 'b', 'c'].map((id) => ({
  instance: { id, name: id }, plugin: { version: '1.0.0' },
  holdReason: id === 'c' ? '已是最新版' : undefined,
}))

describe('matrix update preview', () => {
  it('checks each profile separately and preserves unavailable rows', async () => {
    const check = vi.fn(async () => ({
      a: { verdict: 'incompatible' as const, reason: '版本冲突' },
      b: { verdict: 'unknown' as const, reason: '已有精确版本豁免' },
    }))
    const plan = await previewMatrixUpdate(targets, release, check)
    expect(check).toHaveBeenCalledWith(release.requirements, ['a', 'b'])
    expect(plan.updates).toEqual([targets[1]])
    expect(plan.deferredCount).toBe(2)
    expect(plan.detail).toContain('已有精确版本豁免')
  })

  it('labels missing release metadata as unverified without running a scan', async () => {
    const check = vi.fn()
    const plan = await previewMatrixUpdate(targets, { ...release, requirements: undefined }, check)
    expect(check).not.toHaveBeenCalled()
    expect(plan.detail).toContain('未验证')
    expect(plan.updates.length).toBe(2)
  })
})
