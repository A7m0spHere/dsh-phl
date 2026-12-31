import { tr } from '@/i18n'
import { useInstanceStore, useUIStore } from '@/stores'
import type { Snapshot } from '@/types'

export async function confirmRestoreSnapshot(instanceId: string, snapshot: Snapshot, restoreBindings = false): Promise<boolean> {
  const confirmed = await useUIStore.getState().confirm({
    title: tr('还原「{0}」', snapshot.label),
    message: restoreBindings
      ? tr('将同时恢复快照的 DSH 版本、Node 绑定、插件与配置。当前会话和附件会保留。')
      : tr('快照将替换实例的插件与配置。当前会话、附件、DSH 版本与 Node 绑定会保留。'),
    detail: tr('快照记录了 DSH {0}、{1} 和 {2} 个插件。', snapshot.versionId, snapshot.runtimeId, snapshot.pluginCount),
    confirmLabel: restoreBindings ? tr('回滚版本与环境') : tr('还原快照'),
  })
  if (!confirmed) return false
  await useInstanceStore.getState().restoreSnapshot(instanceId, snapshot.id, restoreBindings)
  return true
}
