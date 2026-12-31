import { tr } from '@/i18n'
import { runtimeConflict } from '@/lib/nodeCompatibility'
import { create } from 'zustand'
import { Cancelled } from '@/services'
import { isDesktop } from '@/lib/desktop'
import { parseThrownError } from '@/lib/errorCodes'
import { HUES } from '@/lib/hue'
import { draftIssues, pickDefaultRuntime, pickDefaultVersion, pickSetupVersion } from '@/lib/wizardDefaults'
import { isRuntimeBusy, isVersionBusy, type InstanceDraft } from '@/types'
import { useCatalogStore } from '@/stores/catalogStore'
import { useInstanceStore } from '@/stores/instanceStore'
import { useSettingsStore } from '@/stores/settingsStore'

export type SetupStep = 'runtime' | 'version' | 'create' | 'launch' | 'open'
type SetupStatus = 'idle' | 'running' | 'cancelling' | 'failed' | 'cancelled' | 'complete'

type Options = Pick<InstanceDraft, 'note' | 'autoPort' | 'port' | 'hue' | 'apiInheritance'>
const defaults: Options = { note: '', autoPort: true, port: 3080, hue: 0, apiInheritance: 'default' }

type NameSuggestion = { copyOf?: string }

function suggestName({ copyOf }: NameSuggestion) {
  const names = new Set(useInstanceStore.getState().instances.map((instance) => instance.name))
  const base = copyOf === undefined ? tr('我的 DSH') : tr('{0} 副本', copyOf)
  let name = base
  let suffix = 2
  while (names.has(name)) name = `${base} ${suffix++}`
  return name
}

interface SetupState extends Options {
  lastStep: 'create' | 'launch' | 'open'
  open: boolean
  status: SetupStatus
  step: SetupStep
  name: string
  // Once edited, even a name identical to the suggestion is user data.
  nameSuggestion: NameSuggestion | null
  refreshSuggestedName: () => void
  versionId: string
  runtimeId: string
  root: string
  instanceId: string | null
  error: string | null
  progress: number | null
  detail: string
  show: (cloneFrom?: string) => void
  close: () => void
  configure: (patch: Partial<Options> & { name?: string; versionId?: string; runtimeId?: string }) => void
  run: (launchAfter?: boolean) => Promise<void>
  cancel: () => void
}

let controller: AbortController | null = null
let transfer: { kind: 'runtime' | 'version'; id: string } | null = null

export const setupIsBusy = (status: SetupStatus) => status === 'running' || status === 'cancelling'

export const useSetupStore = create<SetupState>()((set, get) => ({
  ...defaults,
  lastStep: 'create',
  open: false,
  status: 'idle',
  step: 'runtime',
  name: '',
  nameSuggestion: null,
  refreshSuggestedName() {
    const { nameSuggestion, status, instanceId, open } = get()
    if (open && nameSuggestion && !instanceId && !setupIsBusy(status)) {
      set({ name: suggestName(nameSuggestion) })
    }
  },
  versionId: '',
  runtimeId: '',
  root: '',
  instanceId: null,
  error: null,
  progress: null,
  detail: '',

  show(cloneFrom) {
    if (get().open || setupIsBusy(get().status)) return
    const root = useSettingsStore.getState().root
    const instances = useInstanceStore.getState()
    const source = cloneFrom ? instances.byId(cloneFrom) : undefined
    const catalog = useCatalogStore.getState()
    const version = source
      ? pickDefaultVersion(catalog.versions, source.versionId)
      : pickSetupVersion(catalog.versions, catalog.runtimes)
    const runtime = version && pickDefaultRuntime(catalog.runtimes, version, source?.runtimeId)
    const nameSuggestion = { copyOf: source?.name }
    set({
      ...defaults, port: instances.suggestPort(), hue: source?.hue ?? instances.instances.length % HUES.length,
      lastStep: 'create',
      open: true, status: 'idle', step: 'runtime', root,
      nameSuggestion, name: suggestName(nameSuggestion),
      versionId: version?.id ?? '', runtimeId: runtime?.id ?? '',
      instanceId: null, error: null, progress: null, detail: '',
    })
  },

  close() {
    if (setupIsBusy(get().status)) return
    useSettingsStore.getState().markGuideSeen()
    set({ open: false })
  },

  configure(patch) {
    if (setupIsBusy(get().status) || get().instanceId) return
    if (patch.versionId !== undefined) {
      const catalog = useCatalogStore.getState()
      const version = catalog.versions.find((candidate) => candidate.id === patch.versionId)
      patch = {
        ...patch,
        runtimeId: version ? pickDefaultRuntime(catalog.runtimes, version, get().runtimeId)?.id ?? '' : '',
      }
    }
    set({ ...patch, nameSuggestion: patch.name === undefined ? get().nameSuggestion : null, status: 'idle', error: null })
  },

  async run(launchAfter = true) {
    if (setupIsBusy(get().status)) return
    const config = get()
    const attempt = new AbortController()
    controller = attempt
    const autoOpen = isDesktop && useSettingsStore.getState().autoOpenWebUi
    const lastStep = !launchAfter ? 'create' : autoOpen ? 'open' : 'launch'
    const complete = () => {
      useSettingsStore.getState().markGuideSeen()
      set({ status: 'complete', progress: 1 })
    }
    set({ status: 'running', lastStep, error: null, progress: null, detail: '' })
    const check = () => {
      if (attempt.signal.aborted) throw new Cancelled()
      if (useSettingsStore.getState().root !== config.root) {
        throw new Error(tr('数据目录已变更，请重新打开新建实例窗口。'))
      }
    }

    try {
      check()
      const catalog = useCatalogStore.getState()
      const version = catalog.versions.find((candidate) => candidate.id === config.versionId)
      const runtime = catalog.runtimes.find((candidate) => candidate.id === config.runtimeId)
      if (!version || !runtime) throw new Error(tr('请选择可用的 DSH 版本和 Node，目录为空时可重新加载。'))
      if (version.pendingPublish) throw new Error(tr('所选 DSH 版本尚未上架 npm，请改选可下载的版本。'))
      const conflict = runtimeConflict(runtime, version)
      if (conflict) throw new Error(tr('版本不匹配。{0}', conflict))
      if (isVersionBusy(version) || isRuntimeBusy(runtime)) {
        throw new Error(tr('所选组件有其他任务正在执行，请等待任务结束后重试。'))
      }

      const draft: InstanceDraft = {
        name: config.name.trim(), note: config.note.trim(), kind: 'production', hue: config.hue,
        versionId: version.id, runtimeId: runtime.id,
        autoPort: config.autoPort, port: config.port,
        apiInheritance: config.apiInheritance,
      }
      if (!config.instanceId) {
        const issues = draftIssues(draft, useInstanceStore.getState().instances.map((instance) => instance.name), version, runtime)
        const issue = Object.values(issues)[0]
        if (issue) throw new Error(issue)
      }

      set({ step: 'runtime' })
      if (runtime.state.kind !== 'installed') {
        transfer = { kind: 'runtime', id: runtime.id }
        await catalog.installRuntime(runtime.id)
        transfer = null
        const state = useCatalogStore.getState().runtimeById(runtime.id)?.state
        if (state?.kind === 'failed') throw new Error(state.reason)
        check()
        if (state?.kind !== 'installed') throw new Error(tr('Node 安装尚未完成，请重试。'))
      }

      check()
      set({ step: 'version' })
      if (useCatalogStore.getState().versionById(version.id)?.state.kind !== 'installed') {
        transfer = { kind: 'version', id: version.id }
        await catalog.installVersion(version.id)
        transfer = null
        const state = useCatalogStore.getState().versionById(version.id)?.state
        if (state?.kind === 'failed') throw new Error(state.reason)
        check()
        if (state?.kind !== 'installed') throw new Error(tr('DSH 安装尚未完成，请重试。'))
      }

      check()
      set({ step: 'create' })
      let instanceId = config.instanceId
      if (!instanceId) {
        const instance = await useInstanceStore.getState().createInstance(draft, attempt.signal, (progress) => {
          set({ progress: progress.progress, detail: progress.detail ?? '' })
        })
        instanceId = instance.id
        set({ instanceId })
      }
      if (!useInstanceStore.getState().byId(instanceId)) throw new Error(tr('实例已被移除，请重新打开向导。'))

      check()
      if (lastStep === 'create') return complete()
      set({ step: 'launch', progress: null, detail: '' })
      if (useInstanceStore.getState().stateOf(instanceId).status !== 'running') {
        await useInstanceStore.getState().launch(instanceId, { autoOpenWebUi: false })
      }
      const state = useInstanceStore.getState().stateOf(instanceId)
      if (state.status === 'error' && state.error) {
        throw new Error([state.error.title, state.error.detail, state.error.hint].filter(Boolean).join('\n'))
      }
      check()
      if (state.status !== 'running') throw new Error(tr('DSH 尚未就绪，可重试启动或前往实例查看日志。'))
      if (lastStep !== 'open') return complete()
      if (!state.webUrl) throw new Error(tr('DSH 进程仍在运行，尚未获得 WebUI 认证地址。请前往实例查看日志或停止后重试。'))

      set({ step: 'open' })
      const result = await useInstanceStore.getState().openWebUi(instanceId)
      if (!result.ok) throw new Error(tr('{0}\n实例仍在运行，可以重试打开或前往实例查看详情。', result.reason))
      check()
      complete()
    } catch (error) {
      if (error instanceof Cancelled) {
        const id = get().instanceId
        const stopped = !id || await useInstanceStore.getState().stop(id)
        set(stopped
          ? { status: 'cancelled', error: null }
          : { status: 'failed', error: tr('取消后未能确认 DSH 进程退出，请前往实例重试停止。') })
      } else {
        set({ status: 'failed', error: parseThrownError(error).message })
      }
    } finally {
      transfer = null
      controller = null
    }
  },

  cancel() {
    if (get().status !== 'running') return
    set({ status: 'cancelling' })
    controller?.abort()
    const catalog = useCatalogStore.getState()
    if (transfer?.kind === 'runtime') catalog.cancelRuntime(transfer.id)
    if (transfer?.kind === 'version') catalog.cancelVersion(transfer.id)
    const id = get().instanceId
    if (id) useInstanceStore.getState().cancelLaunch(id)
  },
}))
