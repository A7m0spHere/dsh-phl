import { repository } from '@/services'
import { useInstanceStore } from './instanceStore'
import { useSettingsStore } from './settingsStore'

export async function refreshInstanceRecoveries(): Promise<void> {
  const root = useSettingsStore.getState().root
  if (useInstanceStore.getState().instances.some((instance) => instance.snapshotRecovery)) {
    await useInstanceStore.getState().flushWrites()
  }
  const records = new Map((await repository.listInstances()).map((instance) => [instance.id, instance]))
  if (useSettingsStore.getState().root !== root) return

  // The same read retries the disk transaction. Refresh the affected profiles
  // without reloading runtime states while unrelated instances may be launching.
  useInstanceStore.setState(({ instances }) => ({
    instances: instances.map((instance) => {
      const record = records.get(instance.id)
      if (!record) return instance
      const snapshotChanged = instance.snapshotRecovery || record.snapshotRecovery
      if (!(snapshotChanged || instance.pluginMatrixRecovery || record.pluginMatrixRecovery)) return instance
      return {
        ...instance,
        plugins: record.plugins,
        ...(snapshotChanged && !record.snapshotRecovery ? {
          versionId: record.versionId, runtimeId: record.runtimeId,
        } : {}),
        pluginMatrixRecovery: record.pluginMatrixRecovery,
        snapshotRecovery: record.snapshotRecovery,
      }
    }),
  }))
}
