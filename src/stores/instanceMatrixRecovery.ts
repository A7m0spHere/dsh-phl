import { repository } from '@/services'
import { useInstanceStore } from './instanceStore'
import { useSettingsStore } from './settingsStore'

export async function refreshPluginMatrixRecovery(): Promise<void> {
  const root = useSettingsStore.getState().root
  const records = new Map((await repository.listInstances()).map((instance) => [instance.id, instance]))
  if (useSettingsStore.getState().root !== root) return

  // The same read retries the disk transaction. Refresh the affected profiles
  // without reloading runtime states while unrelated instances may be launching.
  useInstanceStore.setState(({ instances }) => ({
    instances: instances.map((instance) => {
      const record = records.get(instance.id)
      if (!record || !(record.pluginMatrixRecovery || instance.pluginMatrixRecovery)) return instance
      return { ...instance, plugins: record.plugins, pluginMatrixRecovery: record.pluginMatrixRecovery }
    }),
  }))
}
