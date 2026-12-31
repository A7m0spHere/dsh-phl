import { tr } from '@/i18n'
import { Cancelled, repository } from '@/services'
import type { DshVersion } from '@/types'
import { isVersionBusy, keepVersionStateOnRefresh } from '@/types/version'
import { parseThrownError } from '@/lib/errorCodes'
import { acquireTransferSlot, releaseTransferSlot } from './transferCoordinator'
import { maybeHintMirror, observePendingReleases, officialRegistryLooksSlow } from './catalogNotifications'
import { useUIStore } from './uiStore'
import type { CatalogGet, CatalogSet, TransferControllers, VersionActions, VersionTransferProgress } from './catalogTypes'

export function createVersionActions(
  set: CatalogSet,
  get: CatalogGet,
  controllers: TransferControllers,
): VersionActions {
  return {
    async refreshVersions(opts = {}) {
      const silent = !!opts.silent
      const { versionsSyncing, loading } = get()
      if (versionsSyncing || loading) return
      set({ versionsSyncing: true, versionsSyncAttemptedAt: Date.now() })
      try {
        const next = await repository.listVersions()
        const prev = new Map(get().versions.map((version) => [version.id, version]))
        const merged = next.map((version) => {
          const old = prev.get(version.id)
          return old && keepVersionStateOnRefresh(old.state.kind)
            ? { ...version, state: old.state }
            : version
        })
        const added = merged.filter((version) => !prev.has(version.id))
        set({ versions: merged, versionsLoaded: true, versionsSyncedAt: Date.now() })
        observePendingReleases(merged, get().installVersion)
        if (!silent) {
          useUIStore.getState().toast(
            added.length
              ? {
                  kind: 'success',
                  title: added.length === 1 ? tr('发现新版本 {0}', added[0].name) : tr('发现 {0} 个新版本', added.length),
                  message: added.map((version) => version.name).slice(0, 5).join(tr('、')),
                }
              : { kind: 'info', title: tr('已是最新版本'), message: tr('版本目录已同步，没有发现新版本。') },
          )
        }
      } catch (err) {
        console.warn('[phl] version catalog refresh failed:', err)
        if (!silent) {
          useUIStore.getState().toast({
            kind: 'error',
            title: tr('同步版本目录失败'),
            message: parseThrownError(err).message || tr('无法连接发布源，请检查网络后重试。'),
            action: { label: tr('重试'), run: () => void get().refreshVersions() },
          })
        }
      } finally {
        set({ versionsSyncing: false })
      }
    },

    async installVersion(id) {
      const version = get().versions.find((candidate) => candidate.id === id)
      if (!version || isVersionBusy(version) || version.state.kind === 'installed') return
      const controller = new AbortController()
      const key = `v:${id}`
      controllers.set(key, controller)
      const startedAt = Date.now()
      let depsStartedAt = 0
      let lastKind: DshVersion['state']['kind'] = 'queued'
      const patch = (state: DshVersion['state']) => {
        lastKind = state.kind
        set((current) => ({
          versions: current.versions.map((candidate) => (candidate.id === id ? { ...candidate, state } : candidate)),
        }))
      }
      const patchTransfer = (transfer: VersionTransferProgress) =>
        set((current) => ({
          versionTransfers: { ...current.versionTransfers, [id]: transfer },
        }))
      const clearTransfer = () =>
        set((current) => {
          if (!(id in current.versionTransfers)) return current
          const rest = { ...current.versionTransfers }
          delete rest[id]
          return { versionTransfers: rest }
        })

      patch({ kind: 'queued' })
      patchTransfer({ stage: 'queued', progress: 0, bytesDone: 0, bytesPerSec: 0, startedAt })
      try {
        if (!(await acquireTransferSlot(key, controller.signal))) throw new Cancelled()
        await repository.installVersion(
          version,
          (progress) => {
            if (progress.stage === 'downloading') {
              const p = progress.progress ?? 0
              const bytesDone = progress.bytesDone ?? 0
              const bytesPerSec = progress.bytesPerSec ?? 0
              patchTransfer({ stage: 'downloading', progress: p, bytesDone, bytesPerSec, startedAt })
              if (lastKind !== 'downloading') {
                patch({ kind: 'downloading', progress: p, bytesDone, bytesPerSec })
              }
              maybeHintMirror(() => officialRegistryLooksSlow(startedAt, bytesDone))
            } else if (progress.stage === 'extracting') {
              const p = progress.progress ?? 0
              patchTransfer({ stage: 'extracting', progress: p, bytesDone: 0, bytesPerSec: 0, startedAt })
              if (lastKind !== 'extracting') {
                patch({ kind: 'extracting', progress: p })
              }
            } else if (progress.stage === 'installingDeps' || progress.stage === 'installing-deps') {
              // The wire word is camelCase (the Rust enum's serde rename); the
              // kebab form is the browser mock's. Before this matched, the
              // longest stage of a cold install fell through to "verifying"
              // and the page pinned the bar at a fake 97%.
              if (depsStartedAt === 0) depsStartedAt = Date.now()
              const p = progress.progress ?? 0
              patchTransfer({
                stage: 'installing-deps',
                progress: p,
                bytesDone: 0,
                bytesPerSec: 0,
                detail: progress.detail,
                startedAt: depsStartedAt,
              })
              if (lastKind !== 'installing-deps') {
                patch({ kind: 'installing-deps', progress: p })
              }
              maybeHintMirror(() => Date.now() - depsStartedAt > 60_000)
            } else {
              patchTransfer({ stage: 'verifying', progress: 0.97, bytesDone: 0, bytesPerSec: 0, startedAt })
              if (lastKind !== 'verifying') {
                patch({ kind: 'verifying' })
              }
            }
          },
          controller.signal,
        )
        patch({ kind: 'installed', installedAt: new Date().toISOString() })
        useUIStore.getState().toast({
          kind: 'success',
          title: tr('DSH {0} 安装完成', version.name),
          message: tr('现在可以在实例中固定使用这个版本。'),
        })
      } catch (err) {
        if (err instanceof Cancelled) {
          patch({ kind: 'available' })
          useUIStore.getState().toast({ kind: 'info', title: tr('已取消下载 {0}', version.name) })
        } else {
          const parsed = parseThrownError(err)
          const reason = parsed.code ? tr('{0}（{1}）', parsed.message, parsed.hint) : parsed.message || tr('下载中断，未能校验完整性')
          patch({ kind: 'failed', reason })
          useUIStore.getState().toast({
            kind: 'error',
            title: tr('DSH {0} 安装失败', version.name),
            message: reason,
            action: { label: tr('重试'), run: () => get().installVersion(id) },
          })
        }
      } finally {
        clearTransfer()
        releaseTransferSlot(key)
        controllers.delete(key)
      }
    },

    cancelVersion(id) {
      controllers.get(`v:${id}`)?.abort()
    },

    async removeVersion(id) {
      const prev = get().versions.find((v) => v.id === id)?.state
      if (!prev || prev.kind === 'removing') return
      // Pending FIRST — the tree walk below can take seconds, and before this
      // the row sat on "已安装" until the remove finally resolved.
      set((current) => ({
        versions: current.versions.map((version) =>
          version.id === id ? { ...version, state: { kind: 'removing' as const } } : version,
        ),
      }))
      try {
        await repository.removeVersion(id)
      } catch (err) {
        console.warn('[phl] removeVersion failed:', err)
        // The directory is (probably) still there — put the row back.
        set((current) => ({
          versions: current.versions.map((version) =>
            version.id === id ? { ...version, state: prev } : version,
          ),
        }))
        const parsed = parseThrownError(err)
        const message = parsed.code
          ? tr('{0}（{1}）', parsed.message, parsed.hint)
          : parsed.message || tr('版本目录无法移除，可能被其他程序占用。')
        useUIStore.getState().toast({ kind: 'error', title: tr('删除版本失败'), message, duration: 6000 })
        return
      }
      set((current) => ({
        versions: current.versions.map((version) =>
          version.id === id ? { ...version, state: { kind: 'available' } } : version,
        ),
      }))
    },
  }
}
