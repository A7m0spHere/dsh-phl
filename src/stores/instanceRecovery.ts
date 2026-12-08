import type { Instance } from '@/types'
import type { InstanceGet, InstanceSet } from './instanceTypes'
import { useSettingsStore } from './settingsStore'

export async function refreshInstanceRecoveries(
  set: InstanceSet,
  get: InstanceGet,
  read: () => Promise<Instance[]>,
  instanceId?: string,
): Promise<void> {
  const root = useSettingsStore.getState().root
  const previous = new Map(get().instances.map((instance) => [instance.id, instance]))
  const records = new Map((await read()).map((instance) => [instance.id, instance]))
  if (useSettingsStore.getState().root !== root) return

  set(({ instances }) => ({
    instances: instances.map((instance) => {
      const record = records.get(instance.id)
      const before = previous.get(instance.id)
      if (!record || !before || instance.snapshotRecovery !== before.snapshotRecovery ||
        instance.pluginMatrixRecovery !== before.pluginMatrixRecovery) return instance
      const snapshotChanged = before.snapshotRecovery || record.snapshotRecovery
      if (!(instanceId === instance.id || snapshotChanged || before.pluginMatrixRecovery || record.pluginMatrixRecovery)) {
        return instance
      }
      const bindingsUnchanged = instance.versionId === before.versionId && instance.runtimeId === before.runtimeId
      return {
        ...instance,
        ...(instance.plugins === before.plugins ? { plugins: record.plugins } : {}),
        ...(instance.snapshots === before.snapshots ? { snapshots: record.snapshots } : {}),
        ...(bindingsUnchanged && !record.snapshotRecovery ? {
          versionId: record.versionId, runtimeId: record.runtimeId,
        } : {}),
        pluginMatrixRecovery: record.pluginMatrixRecovery,
        snapshotRecovery: record.snapshotRecovery,
      }
    }),
  }))
}
