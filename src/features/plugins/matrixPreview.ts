import { tr } from '@/i18n'
import { parseThrownError } from '@/lib/errorCodes'
import type { PluginChannelVersion, PluginRequirements, PluginTargetCompat } from '@/types'

interface Selection {
  instance: { id: string; name: string }
  plugin: { version: string }
  holdReason?: string
}

/** Run on explicit update only. Two instances on the same DSH may have
 * different profile exemptions, so a version is never a check identity. */
export async function previewMatrixUpdate<T extends Selection>(
  targets: T[],
  release: PluginChannelVersion,
  check: (requirements: PluginRequirements, ids: string[]) => Promise<Record<string, PluginTargetCompat>>,
) {
  const ids = targets.filter((row) => !row.holdReason).map(({ instance }) => instance.id)
  let checks: Record<string, PluginTargetCompat> = {}
  let missing = tr('缺少目标版本的声明')
  if (ids.length && release.requirements) {
    try {
      checks = await check(release.requirements, ids)
      missing = tr('没有该实例的核对结果')
    } catch (err) {
      missing = parseThrownError(err).message
    }
  }

  const updates: T[] = []
  const deferred: string[] = []
  const unverified: string[] = []
  for (const row of targets) {
    const { instance, holdReason } = row
    const result = checks[instance.id]
    if (holdReason || result?.verdict === 'incompatible') {
      deferred.push(tr('{0} · 暂缓更新，{1}', instance.name, holdReason || result.reason || tr('与目标版本冲突')))
      continue
    }
    updates.push(row)
    if (result?.verdict !== 'compatible') {
      unverified.push(tr('{0} · 将更新，未验证（{1}）', instance.name, result?.reason || missing))
    }
  }
  return {
    updates,
    deferredCount: deferred.length,
    summary: tr('将更新 {0} 个实例，暂缓 {1} 个。', updates.length, deferred.length) +
      (updates.length ? tr('逐个保存快照后更新，保留原启停状态。') : tr('保留所有已装版本。')),
    detail: [...deferred, ...unverified].join('\n'),
  }
}
