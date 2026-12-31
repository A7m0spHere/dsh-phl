import { tr } from '@/i18n'
import { Cancelled, repository } from '@/services'
import { isInstanceLiveForSnapshot, type InstalledPlugin } from '@/types'
import { isDesktop } from '@/lib/desktop'
import { parseThrownError } from '@/lib/errorCodes'
import {
  catalogPluginForInstall, findInstalledSelection, findUninstallSelection,
  installedPluginRowKey, isProtectedPlugin, matchesInstalledPlugin, uninstallPluginTransferId,
} from '@/lib/pluginIdentity'
import { acquireTransferSlot, releaseTransferSlot } from './transferCoordinator'
import { useSettingsStore } from './settingsStore'
import { instanceState } from './storeRefs'
import { useUIStore } from './uiStore'
import type {
  CatalogGet,
  CatalogSet,
  LatestVersionState,
  PluginActions,
  PluginTransferState,
  TransferControllers,
} from './catalogTypes'

export const pluginKey = (instanceId: string, pluginId: string) => `p:${instanceId}:${pluginId}`

const latestGen = new Map<string, number>()

/// In-flight enable/disable per plugin. Two clicks raced two writes to the
/// same `cordis.patch.yml`: whichever response landed last patched the UI,
/// while whichever *request* landed last decided the file — the switch could
/// then show the opposite of what DSH loads.
const pluginToggles = new Set<string>()

function patchInstancePlugins(instanceId: string, update: (plugins: InstalledPlugin[]) => InstalledPlugin[]): void {
  const store = instanceState()
  const current = store.byId(instanceId)
  if (current) store.updateInstance(instanceId, { plugins: update(current.plugins) })
}

/**
 * Whether profile changes would be noticed by the *currently running*
 * process. DSH reads `cordis.patch.yml` and the profile's `node_modules`
 * at launch — there is no hot-reload path. While the instance runs, these
 * changes describe the NEXT launch, and the toast must not claim the live
 * process already changed.
 */
function processLive(instanceId: string): boolean {
  const status = instanceState().stateOf(instanceId).status
  return status === 'running' || status === 'starting'
}

async function startLatestCheck(get: CatalogGet, set: CatalogSet, pluginId: string): Promise<void> {
  const gen = (latestGen.get(pluginId) ?? 0) + 1
  latestGen.set(pluginId, gen)
  set((current) => ({ latestVersions: { ...current.latestVersions, [pluginId]: { status: 'checking' } } }))
  const plugin = get().pluginById(pluginId)
  let state: LatestVersionState
  if (!plugin) {
    state = { status: 'error', message: tr('插件 {0} 不在目录中', pluginId) }
  } else {
    try {
      const latest = await repository.latestPluginVersion(plugin)
      state = latest === null ? { status: 'unresolvable' } : { status: 'resolved', latest }
    } catch (err) {
      state = { status: 'error', message: parseThrownError(err).message }
    }
  }
  if (latestGen.get(pluginId) !== gen) return
  set((current) => ({ latestVersions: { ...current.latestVersions, [pluginId]: state } }))
}

function launchLatestChecks(get: CatalogGet, set: CatalogSet, instanceId: string, force: boolean): Promise<void>[] {
  const instance = instanceState().byId(instanceId)
  if (!instance) return []
  const runs: Promise<void>[] = []
  for (const installed of instance.plugins) {
    if (installed.linked || installed.manageable === false) continue
    const plugin = catalogPluginForInstall(get().plugins, installed)
    if (!plugin) continue
    const current = get().latestVersions[plugin.id]
    if (current?.status === 'checking') continue
    if (!force && current !== undefined && current.status !== 'error') continue
    runs.push(startLatestCheck(get, set, plugin.id))
  }
  return runs
}

export function createPluginActions(
  set: CatalogSet,
  get: CatalogGet,
  controllers: TransferControllers,
): PluginActions {
  return {
    async installPlugin(instanceId, pluginId, requestedVersion, selection) {
      const instance = instanceState().byId(instanceId)
      const plugin = get().pluginById(pluginId)
      if (!instance || !plugin) return 'incomplete'
      const root = useSettingsStore.getState().root
      const action = selection ? tr('更新') : tr('安装')
      const key = pluginKey(instanceId, pluginId)
      if (get().pluginTransfers[key] || controllers.has(key)) return 'incomplete'

      const controller = new AbortController()
      controllers.set(key, controller)
      const patch = (transfer: PluginTransferState) =>
        set((current) => ({ pluginTransfers: { ...current.pluginTransfers, [key]: transfer } }))

      try {
        const canInstall = () => {
          const current = instanceState().byId(instanceId)
          if (!current || useSettingsStore.getState().root !== root || current.managementMode === 'external') {
            useUIStore.getState().toast({ kind: 'warn', title: tr('请重新选择可管理的实例') })
            return false
          }
          if (!selection) return true
          const row = findInstalledSelection(current.plugins, selection, isDesktop)
          if (row && requestedVersion && !isProtectedPlugin(row) && matchesInstalledPlugin(plugin, row)) return true
          useUIStore.getState().toast({ kind: 'info', title: tr('无法确认已装插件或版本，请刷新后重试') })
          return false
        }
        if (!canInstall()) return 'incomplete'
        const installed = instance.plugins.find((item) => matchesInstalledPlugin(plugin, item))
        if (isDesktop && installed) {
          const store = instanceState()
          if (isInstanceLiveForSnapshot(store.stateOf(instanceId).status)) {
            useUIStore.getState().toast({ kind: 'info', title: tr('先停止实例，再保存恢复点并更新插件') })
            return 'incomplete'
          }
          if (!(await store.createSnapshot(instanceId))) return 'incomplete'
        }
        patch({ stage: 'queued', progress: 0, bytesDone: 0, bytesPerSec: 0 })
        if (!(await acquireTransferSlot(key, controller.signal))) throw new Cancelled()
        // Taking the snapshot and waiting for a slot can outlive the selection.
        if (!canInstall()) return 'incomplete'
        patch({ stage: 'preparing', progress: 0, bytesDone: 0, bytesPerSec: 0 })
        const { version, registryId, trust, enabled, cleanupWarning } = await repository.installPlugin(
          plugin,
          instance,
          (progress) =>
            patch({
              stage:
                progress.stage === 'extracting' || progress.stage === 'installing-deps'
                  ? 'installing'
                  : progress.stage === 'installingDeps'
                    ? 'deps'
                    : progress.stage,
              progress: progress.progress ?? 0,
              bytesDone: progress.bytesDone ?? 0,
              bytesPerSec: progress.bytesPerSec ?? 0,
            }),
          controller.signal,
          requestedVersion,
          selection?.version,
        )
        // The badge must match what Rust just committed to disk: `trust`
        // arrives on the outcome and is patched straight onto the row, so
        // the correct level shows immediately instead of waiting for the
        // next full disk reload of the instance record.
        patchInstancePlugins(instanceId, (plugins) =>
          plugins.some((installed) => matchesInstalledPlugin(plugin, installed))
            ? plugins.map((installed) =>
                matchesInstalledPlugin(plugin, installed)
                  ? { ...installed, pluginId, version, registryId: registryId ?? installed.registryId,
                    enabled: enabled ?? (!selection || installed.enabled), ...(trust ? { trust } : {}) }
                  : installed,
              )
            : [...plugins, { pluginId, version, registryId, enabled: enabled ?? true, ...(trust ? { trust } : {}) }],
        )
        const live = processLive(instanceId)
        useUIStore.getState().toast({
          kind: cleanupWarning ? 'warn' : 'success',
          title: tr('已{0}到「{1}」{2}', action, instance.name, cleanupWarning ? tr('，待清理') : ''),
          message:
            (live
              ? tr('{0} {1} · 实例正在运行，重启后由 DSH 决定是否加载', plugin.name, version)
              : `${plugin.name} ${version}`) + (cleanupWarning ? '\n' + cleanupWarning : ''),
        })
        return cleanupWarning ? 'cleanup-pending' : 'installed'
      } catch (err) {
        if (err instanceof Cancelled) {
          useUIStore.getState().toast({ kind: 'info', title: tr('已取消{0} {1}', action, plugin.name) })
        } else {
          const reason = parseThrownError(err).message
          useUIStore.getState().toast({
            kind: 'error',
            title: tr('{0} {1}失败', plugin.name, action),
            message: reason,
            action: { label: tr('重试'), run: () => void get().installPlugin(instanceId, pluginId, requestedVersion, selection) },
          })
        }
        return 'incomplete'
      } finally {
        releaseTransferSlot(key)
        controllers.delete(key)
        set((current) => {
          const pluginTransfers = { ...current.pluginTransfers }
          delete pluginTransfers[key]
          return { pluginTransfers }
        })
      }
    },

    cancelPlugin(instanceId, pluginId) {
      controllers.get(pluginKey(instanceId, pluginId))?.abort()
    },

    async refreshLatestVersions(instanceId) {
      await Promise.all(launchLatestChecks(get, set, instanceId, false))
    },

    async recheckLatestVersions(instanceId) {
      await Promise.all(launchLatestChecks(get, set, instanceId, true))
    },

    async setPluginEnabled(instanceId, selection, enabled) {
      const instance = instanceState().byId(instanceId)
      if (!instance || instance.managementMode === 'external') return
      const installed = findInstalledSelection(instance.plugins, selection, isDesktop)
      if (!installed) {
        useUIStore.getState().toast({ kind: 'warn', title: tr('无法确认选中的已装插件') })
        return
      }
      const root = useSettingsStore.getState().root
      const key = installedPluginRowKey(instanceId, installed)
      if (pluginToggles.has(key)) return
      pluginToggles.add(key)
      const label = catalogPluginForInstall(get().plugins, installed)?.name ?? installed.registryId ?? installed.pluginId
      try {
        await repository.setPluginEnabled(instance, installed, enabled)
        if (useSettingsStore.getState().root !== root) return
        const current = instanceState().byId(instanceId)
        if (!current || current.managementMode === 'external') return
        const confirmed = findInstalledSelection(current.plugins, installed, isDesktop)
        if (!confirmed) return
        const plugins = current.plugins.map((plugin) => plugin === confirmed ? { ...plugin, enabled } : plugin)
        instanceState().updateInstance(instanceId, { plugins })
        const live = processLive(instanceId)
        useUIStore.getState().toast(
          live
            ? { kind: 'info', title: tr('{0} {1}配置已保存，重启实例后生效', label, enabled ? tr('启用') : tr('停用')) }
            : { kind: 'success', title: `${label} ${enabled ? tr('已启用') : tr('已停用')}` },
        )
      } catch (err) {
        useUIStore.getState().toast({
          kind: 'error',
          title: tr('{0} {1}失败', label, enabled ? tr('启用') : tr('停用')),
          message: parseThrownError(err).message,
        })
      } finally {
        pluginToggles.delete(key)
      }
    },

    async uninstallPlugin(instanceId, selection) {
      const instance = instanceState().byId(instanceId)
      if (!instance) return
      const removed = findUninstallSelection(instance.plugins, selection, isDesktop)
      if (!removed || instance.managementMode === 'external') {
        useUIStore.getState().toast({ kind: 'warn', title: tr('无法确认选中的已装插件'), message: tr('退出并重新打开 PHL 后再选中该插件。') })
        return
      }
      const label = catalogPluginForInstall(get().plugins, removed)?.name ?? removed.registryId ?? removed.pluginId
      // Uninstall progress belongs to the exact installed row, not the
      // catalog id that two legacy rows can share.
      const key = pluginKey(instanceId, uninstallPluginTransferId(removed))
      if (get().pluginTransfers[key]) return
      set((current) => ({
        pluginTransfers: {
          ...current.pluginTransfers,
          [key]: { stage: 'removing', progress: 0, bytesDone: 0, bytesPerSec: 0 },
        },
      }))
      try {
        await repository.uninstallPlugin(instance, removed)
        patchInstancePlugins(instanceId, (plugins) => {
          const selected = findUninstallSelection(plugins, removed, isDesktop)
          return selected ? plugins.filter((plugin) => plugin !== selected) : plugins
        })
      } catch (err) {
        useUIStore.getState().toast({ kind: 'error', title: tr('{0} 卸载失败', label), message: parseThrownError(err).message })
        return
      } finally {
        set((current) => {
          const transfers = { ...current.pluginTransfers }
          delete transfers[key]
          return { pluginTransfers: transfers }
        })
      }
      const live = processLive(instanceId)
      useUIStore.getState().toast({
        kind: 'info',
        title: tr('已从「{0}」移除 {1}', instance.name, label),
        ...(live ? { message: tr('实例正在运行，该插件已随进程加载，重启后不再出现') } : {}),
      })
    },
  }
}
