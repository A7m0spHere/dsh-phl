import { tr } from '@/i18n'
import { Cancelled, repository } from '@/services'
import { parseThrownError } from '@/lib/errorCodes'
import type { Runtime } from '@/types'
import { isRuntimeBusy } from '@/types/runtime'
import { acquireTransferSlot, releaseTransferSlot } from './transferCoordinator'
import { maybeHintMirror, officialRegistryLooksSlow } from './catalogNotifications'
import { useUIStore } from './uiStore'
import type { CatalogGet, CatalogSet, RuntimeActions, RuntimeTransferProgress, TransferControllers } from './catalogTypes'

export function createRuntimeActions(
  set: CatalogSet,
  get: CatalogGet,
  controllers: TransferControllers,
): RuntimeActions {
  return {
    async installRuntime(id) {
      const runtime = get().runtimes.find((candidate) => candidate.id === id)
      if (!runtime || isRuntimeBusy(runtime) || runtime.state.kind === 'installed') return
      const controller = new AbortController()
      const key = `r:${id}`
      controllers.set(key, controller)
      const startedAt = Date.now()
      let lastKind: Runtime['state']['kind'] = 'queued'
      const patch = (state: Runtime['state']) => {
        lastKind = state.kind
        set((current) => ({
          runtimes: current.runtimes.map((candidate) => (candidate.id === id ? { ...candidate, state } : candidate)),
        }))
      }
      const patchTransfer = (transfer: RuntimeTransferProgress) =>
        set((current) => ({
          runtimeTransfers: { ...current.runtimeTransfers, [id]: transfer },
        }))
      const clearTransfer = () =>
        set((current) => {
          if (!(id in current.runtimeTransfers)) return current
          const rest = { ...current.runtimeTransfers }
          delete rest[id]
          return { runtimeTransfers: rest }
        })

      patch({ kind: 'queued' })
      patchTransfer({ stage: 'queued', progress: 0, bytesDone: 0, bytesPerSec: 0 })
      try {
        if (!(await acquireTransferSlot(key, controller.signal))) throw new Cancelled()
        await repository.installRuntime(
          runtime,
          (progress) => {
            if (progress.stage === 'downloading') {
              const p = progress.progress ?? 0
              const bytesDone = progress.bytesDone ?? 0
              const bytesPerSec = progress.bytesPerSec ?? 0
              patchTransfer({ stage: 'downloading', progress: p, bytesDone, bytesPerSec })
              if (lastKind !== 'downloading') {
                patch({ kind: 'downloading', progress: p, bytesDone, bytesPerSec })
              }
              maybeHintMirror(() => officialRegistryLooksSlow(startedAt, bytesDone))
            } else if (progress.stage === 'verifying') {
              // Before this, verifying fell into the `extracting 0` branch and
              // the bar jumped back to 0% reading "正在解压…" during the
              // SHASUMS check.
              patchTransfer({ stage: 'verifying', progress: 0, bytesDone: 0, bytesPerSec: 0 })
              if (lastKind !== 'verifying') {
                patch({ kind: 'verifying' })
              }
            } else {
              const p = progress.progress ?? 0
              patchTransfer({ stage: 'extracting', progress: p, bytesDone: 0, bytesPerSec: 0 })
              if (lastKind !== 'extracting') {
                patch({ kind: 'extracting', progress: p })
              }
            }
          },
          controller.signal,
        )
        patch({ kind: 'installed', installedAt: new Date().toISOString() })
        useUIStore.getState().toast({ kind: 'success', title: tr('{0} 安装完成', runtime.name) })
      } catch (err) {
        if (err instanceof Cancelled) {
          patch({ kind: 'available' })
        } else {
          const parsed = parseThrownError(err)
          const reason = parsed.code ? tr('{0}（{1}）', parsed.message, parsed.hint) : parsed.message || tr('下载失败')
          patch({ kind: 'failed', reason })
          useUIStore.getState().toast({ kind: 'error', title: tr('{0} 安装失败', runtime.name), message: reason })
        }
      } finally {
        clearTransfer()
        releaseTransferSlot(key)
        controllers.delete(key)
      }
    },

    cancelRuntime(id) {
      controllers.get(`r:${id}`)?.abort()
    },

    async removeRuntime(id) {
      const prev = get().runtimes.find((r) => r.id === id)?.state
      if (!prev || prev.kind === 'removing') return
      set((current) => ({
        runtimes: current.runtimes.map((runtime) =>
          runtime.id === id ? { ...runtime, state: { kind: 'removing' as const } } : runtime,
        ),
      }))
      try {
        await repository.removeRuntime(id)
      } catch (err) {
        // Put the row back — the directory is still there (or coming back).
        set((current) => ({
          runtimes: current.runtimes.map((runtime) =>
            runtime.id === id ? { ...runtime, state: prev } : runtime,
          ),
        }))
        useUIStore.getState().toast({
          kind: 'error',
          title: tr('删除 Runtime 失败'),
          message: parseThrownError(err).message || tr('目录可能被其他程序占用。'),
          duration: 6000,
        })
        return
      }
      set((current) => ({
        runtimes: current.runtimes.map((runtime) =>
          runtime.id === id ? { ...runtime, state: { kind: 'available' } } : runtime,
        ),
      }))
    },
  }
}
