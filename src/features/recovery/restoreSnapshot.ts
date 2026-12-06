import { useInstanceStore, useUIStore } from '@/stores'
import type { Snapshot } from '@/types'

export async function confirmRestoreSnapshot(instanceId: string, snapshot: Snapshot, restoreBindings = false): Promise<boolean> {
  const confirmed = await useUIStore.getState().confirm({
    title: `还原「${snapshot.label}」`,
    message: restoreBindings
      ? '将同时恢复快照的 DSH 版本、Node 绑定、插件与配置。当前会话和附件会保留。'
      : '快照将替换实例的插件与配置。当前会话、附件、DSH 版本与 Node 绑定会保留。',
    detail: `快照记录了 DSH ${snapshot.versionId}、${snapshot.runtimeId} 和 ${snapshot.pluginCount} 个插件。`,
    confirmLabel: restoreBindings ? '回滚版本与环境' : '还原快照',
  })
  if (!confirmed) return false
  await useInstanceStore.getState().restoreSnapshot(instanceId, snapshot.id, restoreBindings)
  return true
}
