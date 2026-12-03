import { repository } from '@/services'
import { useInstanceStore } from '@/stores'

export async function repairPluginHealth(instanceId: string, actions: string[]) {
  const { installedPlugins, ...report } = await repository.pluginHealthRepair(instanceId, actions)
  if (installedPlugins) await useInstanceStore.getState().updateInstance(instanceId, { plugins: installedPlugins })
  return report
}
