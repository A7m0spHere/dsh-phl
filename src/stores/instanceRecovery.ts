import { repository } from '@/services'
import type { Instance } from '@/types'
import { useInstanceStore } from './instanceStore'
import { useSettingsStore } from './settingsStore'

export async function retryInstanceRecovery(id: string): Promise<'recovered' | 'pending' | 'unknown'> {
  const root = useSettingsStore.getState().root
  if (useInstanceStore.getState().byId(id)?.snapshotRecovery) {
    await useInstanceStore.getState().flushWrites()
  }
  if (useSettingsStore.getState().root !== root) return 'unknown'
  const records = new Map((await repository.recoverInstanceTransactions(id)).map((instance) => [instance.id, instance]))
  if (useSettingsStore.getState().root !== root) return 'unknown'

  applyRecoveryRecords(records, id)
  const record = records.get(id)
  if (!record) return 'unknown'
  return record.snapshotRecovery || record.pluginMatrixRecovery ? 'pending' : 'recovered'
}


/** Refresh information after another operation fails, without ever recovering. */
export async function refreshInstanceRecoveries(): Promise<void> {
  const root = useSettingsStore.getState().root
  const records = new Map((await repository.listInstances()).map((instance) => [instance.id, instance]))
  if (useSettingsStore.getState().root === root) applyRecoveryRecords(records)
}

function applyRecoveryRecords(records: Map<string, Instance>, restoredSnapshotId?: string): void {
  // A matrix journal may affect peers, but a recovery result must not
  // reset unrelated instances' runtime states while they are launching.
  useInstanceStore.setState(({ instances }) => ({
    instances: instances.map((instance) => {
      const record = records.get(instance.id)
      if (!record) return instance
      const snapshotChanged = instance.snapshotRecovery || record.snapshotRecovery
      if (!(snapshotChanged || instance.pluginMatrixRecovery || record.pluginMatrixRecovery)) return instance
      return {
        ...instance,
        plugins: record.plugins,
        ...(instance.id === restoredSnapshotId && snapshotChanged && !record.snapshotRecovery ? {
          versionId: record.versionId, runtimeId: record.runtimeId,
        } : {}),
        pluginMatrixRecovery: record.pluginMatrixRecovery,
        snapshotRecovery: record.snapshotRecovery,
      }
    }),
  }))
}
