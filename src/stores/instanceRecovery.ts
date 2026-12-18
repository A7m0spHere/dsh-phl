import { repository } from '@/services'
import type { Instance } from '@/types'
import { useInstanceStore } from './instanceStore'
import { useSettingsStore } from './settingsStore'

type RecoveryBaseline = Pick<Instance, 'id' | 'versionId' | 'runtimeId'>

export async function retryInstanceRecovery(id: string): Promise<'recovered' | 'pending' | 'unknown'> {
  const root = useSettingsStore.getState().root
  const selected = useInstanceStore.getState().byId(id)
  const baseline: RecoveryBaseline | undefined = selected
    ? { id, versionId: selected.versionId, runtimeId: selected.runtimeId } : undefined
  if (selected?.snapshotRecovery) {
    await useInstanceStore.getState().flushWrites()
  }
  if (useSettingsStore.getState().root !== root) return 'unknown'
  const records = new Map((await repository.recoverInstanceTransactions(id)).map((instance) => [instance.id, instance]))
  if (useSettingsStore.getState().root !== root) return 'unknown'

  applyRecoveryRecords(records, baseline)
  const record = records.get(id)
  if (!record) return 'unknown'
  return record.snapshotRecovery || record.pluginMatrixRecovery ? 'pending' : 'recovered'
}

/** Refresh information after another operation fails, without ever recovering. */
export async function refreshInstanceRecoveries(instanceId?: string): Promise<void> {
  const root = useSettingsStore.getState().root
  const instances = await repository.listInstances()
  const records = new Map(instances
    .filter((instance) => instanceId === undefined || instance.id === instanceId)
    .map((instance) => [instance.id, instance]))
  if (useSettingsStore.getState().root === root) applyRecoveryRecords(records)
}

function applyRecoveryRecords(records: Map<string, Instance>, baseline?: RecoveryBaseline): void {
  // A matrix journal may affect peers, but a recovery result must not
  // reset unrelated instances' runtime states while they are launching.
  useInstanceStore.setState(({ instances }) => ({
    instances: instances.map((instance) => {
      const record = records.get(instance.id)
      if (!record) return instance
      const snapshotChanged = instance.snapshotRecovery || record.snapshotRecovery
      // A passive refresh may already have cleared the pending banner. Only
      // the explicit reply can adopt bindings, and only over the click-time
      // binding so it cannot replace a newer independent local edit.
      const adoptBindings = baseline?.id === instance.id && !record.snapshotRecovery &&
        baseline.versionId === instance.versionId && baseline.runtimeId === instance.runtimeId
      if (!(adoptBindings || snapshotChanged || instance.pluginMatrixRecovery || record.pluginMatrixRecovery)) return instance
      return {
        ...instance,
        plugins: record.plugins,
        ...(adoptBindings ? {
          versionId: record.versionId, runtimeId: record.runtimeId,
        } : {}),
        pluginMatrixRecovery: record.pluginMatrixRecovery,
        snapshotRecovery: record.snapshotRecovery,
      }
    }),
  }))
}
