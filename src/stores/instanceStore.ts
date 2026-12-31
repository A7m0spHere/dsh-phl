import { tr } from '@/i18n'
import { parseThrownError } from '@/lib/errorCodes'
import { create } from 'zustand'
import { repository, type CreateProgress } from '@/services'
import { isDesktop, adoptProcesses } from '@/lib/desktop'
import { createOptimisticQueue } from '@/lib/optimisticQueue'
import { suggestWebPort } from '@/lib/ports'
import { draftIssues } from '@/lib/wizardDefaults'
import type { Instance, InstanceDraft, InstanceRuntimeState, Snapshot } from '@/types'
import { mergeInstanceRefresh, type RefreshEdits } from './instanceRefresh'
import { registerInstanceStore } from './storeRefs'
import { useSettingsStore } from './settingsStore'
import { useUIStore } from './uiStore'
import { STOPPED, createLifecycleActions } from './instanceLifecycleActions'
import { abortSnapshotCopy, createSnapshotActions } from './instanceSnapshotActions'
import type { CopyProgress } from '@/services/repository'
import type { InstanceProcessControls } from './instanceTypes'

/**
 * The instance store: one public surface (`useInstanceStore`) composed from
 * three modules so each business concern owns its own state transitions:
 *
 * - `instanceLifecycleActions.ts` — launch / stop / exit-event handling /
 *   WebUI open, and the controllers & sets they keep privately.
 * - `instanceSnapshotActions.ts` — the create/restore/delete snapshot copy
 *   workflows and the one-copy-per-instance guard.
 * - this file — the instance list, adoption, CRUD, the optimistic save
 *   queue, and the selectors everyone else reads.
 */
export interface InstanceState extends InstanceProcessControls {
  instances: Instance[]
  /** Live status keyed by instance id; kept apart from the persisted model. */
  states: Record<string, InstanceRuntimeState>
  loaded: boolean
  /** The instance the launch dock currently targets. */
  focusId: string | null
  setFocus: (id: string) => void

  createProgress: CreateProgress | null
  /**
   * Live snapshot copies keyed by instance id. Snapshot create AND restore
   * are local tree copies that can run for a while on a plugin-heavy
   * instance; both report progress here.
   */
  snapshotTransfers: Record<string, CopyProgress>
  /**
   * Which copy the progress above belongs to, so the UI can say
   * "正在复制 / 正在还原" truthfully. The transfer map keys one slot per
   * instance: create and restore are mutually exclusive (`snapshotControllers`
   * guards both).
   */
  snapshotOps: Record<string, 'create' | 'restore'>
  /**
   * Snapshot deletes walking the tree, keyed `${instanceId}:${snapshotId}`.
   * Same lesson as `deleting` below: the row must show work-in-progress and
   * ignore repeat clicks instead of parking the user on a busy-lock error.
   */
  deletingSnapshots: Record<string, true>
  /**
   * Instances whose teardown the backend is walking right now (a GB-deep
   * `node_modules` delete takes real seconds). The row shows "删除中…" and
   * ignores repeat clicks — before this the interface sat frozen through
   * the delete and users clicked into a busy-lock error.
   */
  deleting: Record<string, true>
  /**
   * Instances whose tree a clone is copying right now (the copy can run
   * minutes on a plugin-heavy instance). Same lesson as `deleting`: the row
   * must show the click landed, and a second clone of the same source is
   * absorbed instead of hitting the backend busy lock.
   */
  cloning: Record<string, true>

  load: () => Promise<void>
  /** Forces a re-read — used when the data root changes under the app. */
  reload: () => Promise<void>
  /**
   * Takes over DSH children that survived a PHL restart (their instances
   * were launched by a previous session), and reports ones PHL refused to
   * adopt. Called once at boot after `load()` resolved.
   */
  adoptPreviousSession: () => Promise<void>

  /**
   * Binds the process-exit listener (lifecycle module). Called from `load()`;
   * the latch inside makes repeat calls no-ops. Internal seam, not UI-facing.
   */
  ensureExitListener: () => void

  createSnapshot: (id: string) => Promise<Snapshot | null>
  restoreSnapshot: (id: string, snapshotId: string, restoreBindings?: boolean) => Promise<void>
  /** Abort the copy leg of the instance's in-flight create/restore. */
  cancelSnapshot: (id: string) => void
  deleteSnapshot: (id: string, snapshotId: string) => Promise<void>

  createInstance: (
    draft: InstanceDraft,
    signal?: AbortSignal,
    onProgress?: (progress: CreateProgress) => void,
  ) => Promise<Instance>
  cloneInstance: (id: string, name: string) => Promise<Instance | null>
  /** Register a committed instance once without resetting a live process. */
  admitInstance: (instance: Instance) => void
  /**
   * Persist a patch through the optimistic queue. The returned promise settles
   * with whether the write actually landed — `true` only after the backend
   * confirmed persistence. Callers that announce success (toasts, closing an
   * edit form) MUST await it: firing it off means the failure toast comes from
   * the queue's `onError` and nothing else.
   */
  updateInstance: (id: string, patch: Partial<Instance>) => Promise<boolean>
  deleteInstance: (id: string) => Promise<boolean>
  toggleFavorite: (id: string) => void
  dismissError: (id: string) => void
  /**
   * Fills in `diskUsage` by measuring the real trees. Memory-only: the size
   * is observed, not configuration, so it must not be written back into
   * `instance.json`.
   */
  measureDiskUsage: () => Promise<void>

  byId: (id: string) => Instance | undefined
  stateOf: (id: string) => InstanceRuntimeState
  portsInUse: () => Map<number, string>
  suggestPort: () => number
  runningCount: () => number
  hasPendingWrites: () => boolean
  flushWrites: () => Promise<void>
}

let listRoot: string | undefined
let listing: { task: Promise<void>; edits: RefreshEdits } | undefined
const instanceWriters = new Map<string, ReturnType<typeof createOptimisticQueue<Instance>>>()
const derivedFields = new Set<keyof Instance>(['plugins', 'snapshots', 'diskUsage', 'dshHome', 'workspace'])

export const useInstanceStore = create<InstanceState>()((set, get) => {
  // The lifecycle (launch/stop/exit/WebUI) and snapshot workflows live in
  // their own modules; the factories bind to this store's `set`/`get` so
  // every transition still runs on the one public surface the rest of the
  // app reads.
  const lifecycle = createLifecycleActions(set, get)
  const snapshots = createSnapshotActions(set, get)
  return {
  instances: [],
  states: {},
  loaded: false,
  focusId: null,
  setFocus: (focusId) => set({ focusId }),
  createProgress: null,
  snapshotTransfers: {},
  snapshotOps: {},
  deletingSnapshots: {},
  deleting: {},
  cloning: {},

  load() {
    if (listRoot === useSettingsStore.getState().root) {
      if (listing) return listing.task
      if (get().loaded) return Promise.resolve()
    }
    return get().reload()
  },

  reload() {
    const root = useSettingsStore.getState().root
    const switched = listRoot !== undefined && listRoot !== root
    listRoot = root
    lifecycle.ensureExitListener()
    // Even when the new read fails, never expose the old root's rows for editing.
    if (switched) {
      instanceWriters.clear()
      set({ instances: [], states: {}, focusId: null, loaded: false })
    } else {
      set({ loaded: false })
    }
    const before = get().instances
    const edits: RefreshEdits = new Map()
    for (const [id, writer] of instanceWriters) if (writer.busy) edits.set(id, new Set(writer.pendingKeys))

    const active = () => listing?.task === task && useSettingsStore.getState().root === root
    const task: Promise<void> = repository.listInstances().then((rows) => {
      if (!active()) return
      set((current) => {
        const instances = mergeInstanceRefresh(before, current.instances, rows, edits)
        const states: Record<string, InstanceRuntimeState> = {}
        for (const i of instances) states[i.id] = current.states[i.id] ?? STOPPED
        const focusId = current.focusId && Object.hasOwn(states, current.focusId) ? current.focusId : null
        return { instances, states, focusId, loaded: true }
      })
    }).catch((error) => {
      if (active()) throw error
    }).finally(() => {
      if (listing?.task === task) listing = undefined
    })
    listing = { task, edits }
    return task
  },

  async adoptPreviousSession() {
    if (!isDesktop) return
    let report
    try {
      report = await adoptProcesses()
    } catch (err) {
      // Adoption is a boot nicety: a failure must not break the app the
      // user just restarted — the instances simply start as stopped.
      console.error('[phl] process adoption failed:', err)
      return
    }
    if (!report.adopted.length && !report.dropped.length) return
    let changed = false
    const states = { ...get().states }
    for (const a of report.adopted) {
      if (!get().byId(a.instanceId)) continue
      states[a.instanceId] = {
        ...(a.safeMode ? { safeMode: true, activePort: a.port } : {}),
        status: 'running',
        progress: 1,
        pid: a.pid,
        startedAt: Date.now(),
        webUrl: a.webUrl ?? undefined,
      }
      changed = true
    }
    if (changed) set({ states })
    const ui = useUIStore.getState()
    if (report.adopted.length > 0) {
      ui.toast({
        kind: 'info',
        title: tr('已接管上次会话仍在本机运行的 {0} 个 DSH 进程', report.adopted.length),
        message: tr('停止与「打开 WebUI」对这些实例照常可用。'),
        duration: 6000,
      })
    }
    for (const d of report.dropped) {
      if (!d.keptRunning) continue
      ui.toast({
        kind: 'warn',
        title: tr('发现无法确认的遗留 DSH 进程'),
        message: tr('{0}（PID {1}）。PHL 不会接管或终止它。', d.reason, d.pid),
        duration: 8000,
      })
    }
  },

  /* lifecycle (launch/stop/exit/WebUI) and snapshot workflows: see the
   * two action modules; spread into this store so the public surface is
   * unchanged for every existing consumer. */
  ...lifecycle,
  ...snapshots,

  /* ---------------- CRUD ---------------- */

  async createInstance(draft, signal = new AbortController().signal, onProgress) {
    // Creation and template imports share the same lock and admission path.
    if (get().createProgress) throw new Error(tr('已有实例创建任务进行中，请稍后重试。'))
    // A download may have taken minutes since setup validated the draft.
    const issue = Object.values(draftIssues(draft, get().instances.map((row) => row.name)))[0]
    if (issue) throw new Error(issue)
    if (draft.autoPort) draft = { ...draft, port: get().suggestPort() }
    const root = useSettingsStore.getState().root
    set({ createProgress: { step: 'create', progress: 0 } })
    try {
      const instance = await repository.createInstance(draft, (progress) => {
        set({ createProgress: progress })
        onProgress?.(progress)
      }, signal)
      if (useSettingsStore.getState().root !== root) {
        throw new Error(tr('数据目录已变更，请回到原目录查看已创建的实例。'))
      }
      get().admitInstance(instance)
      return instance
    } finally {
      set({ createProgress: null })
    }
  },

  async cloneInstance(id, name) {
    const source = get().byId(id)
    if (!source || get().cloning[id]) return null
    // Pending FIRST, exactly like `deleting`: the clone copies the whole
    // dsh-home (minutes on a plugin-heavy instance), and before this the row
    // sat unchanged until the copy resolved — repeat clicks just stacked
    // backend busy-lock toasts.
    set({ cloning: { ...get().cloning, [id]: true } })
    // A failed clone used to surface nowhere: the throw escaped as an
    // unhandled rejection and the list kept showing the old count. Report it
    // like every other destructive-write failure does.
    let clone: Instance | null = null
    try {
      clone = await repository.cloneInstance(source, name, get().suggestPort())
    } catch (err) {
      const e = parseThrownError(err)
      useUIStore.getState().toast({
        kind: 'error',
        title: tr('克隆「{0}」失败', source.name),
        message: e.message,
      })
    } finally {
      set((s) => {
        const cloning = { ...s.cloning }
        delete cloning[id]
        return { cloning }
      })
    }
    if (!clone) return null
    get().admitInstance(clone)
    useUIStore.getState().toast({
      kind: 'success',
      title: tr('已克隆为「{0}」', clone.name),
      message: tr('版本、Runtime 与 {0} 个插件均已复制，端口 :{1}', source.plugins.length, clone.port),
      action: {
        label: tr('打开'),
        run: () => useUIStore.getState().push({ name: 'instance', id: clone.id }),
      },
    })
    return clone
  },

  admitInstance(instance) {
    if (get().instances.some((i) => i.id === instance.id)) return
    set({
      instances: [...get().instances, instance],
      states: { ...get().states, [instance.id]: STOPPED },
    })
  },

  updateInstance(id, patch) {
    const before = get().byId(id)
    if (!before) return Promise.resolve(false)
    const publish = (changes: Partial<Instance>) => {
      if (listing) {
        const keys = listing.edits.get(id) ?? new Set<keyof Instance>()
        for (const key of Object.keys(changes) as (keyof Instance)[]) keys.add(key)
        listing.edits.set(id, keys)
      }
      set({ instances: get().instances.map((i) => i.id === id ? { ...i, ...changes } : i) })
    }
    const persisted: Partial<Instance> = {}
    const derived: Partial<Instance> = {}
    for (const key of Object.keys(patch) as (keyof Instance)[]) {
      if (key === 'id') continue
      Object.assign(derivedFields.has(key) ? derived : persisted, { [key]: patch[key] })
    }
    if (Object.keys(derived).length) publish(derived)
    if (!Object.keys(persisted).length) return Promise.resolve(true)
    let writer = instanceWriters.get(id)
    if (!writer) {
      writer = createOptimisticQueue({
        read: () => get().byId(id)!,
        publish,
        write: (value, previous) => repository.saveInstance(value, {
          versionId: previous.versionId, runtimeId: previous.runtimeId,
        }),
        onError: (err) => useUIStore.getState().toast({
          kind: 'error', title: tr('保存「{0}」的修改失败', before.name), message: parseThrownError(err).message,
        }),
      })
      instanceWriters.set(id, writer)
    }
    return writer.enqueue(persisted)
  },

  async deleteInstance(id) {
    const instance = get().byId(id)
    if (!instance) return false
    if (get().deleting[id]) return false // a teardown for this row is already walking
    if (instanceWriters.get(id)?.busy) {
      useUIStore.getState().toast({ kind: 'info', title: tr('请等待实例配置保存完成后再删除') })
      return false
    }
    lifecycle.cancelLaunch(id)
    // A snapshot copy in flight is reading the very tree that is about to
    // vanish — abort it and drop its progress row.
    abortSnapshotCopy(id)
    if (get().snapshotTransfers[id] !== undefined) {
      const transfers = { ...get().snapshotTransfers }
      delete transfers[id]
      set({ snapshotTransfers: transfers })
    }
    // Pending FIRST: the tree walk takes seconds, and the user must see the
    // click land (row badge + task center "删除实例") before it does.
    set({ deleting: { ...get().deleting, [id]: true } })
    try {
      await repository.deleteInstance(id)
    } catch (err) {
      set((s) => {
        const deleting = { ...s.deleting }
        delete deleting[id]
        return { deleting }
      })
      const parsed = parseThrownError(err)
      useUIStore.getState().toast({
        kind: 'error',
        title: tr('删除「{0}」失败', instance.name),
        message: parsed.message,
        action: { label: tr('重试'), run: () => void get().deleteInstance(id) },
      })
      return false
    }
    set((s) => {
      const deleting = { ...s.deleting }
      delete deleting[id]
      const states = { ...s.states }
      delete states[id]
      return {
        deleting,
        instances: s.instances.filter((i) => i.id !== id),
        states,
        focusId: s.focusId === id ? null : s.focusId,
      }
    })
    instanceWriters.delete(id)
    useUIStore.getState().toast({
      kind: 'info',
      title: instance.managementMode === 'external' ? tr('已移除「{0}」的登记', instance.name) : tr('已删除「{0}」', instance.name),
      message: instance.managementMode === 'external'
        ? tr('原目录保持不变。')
        : tr('该实例的 DSH_HOME、插件与 workspace 已一并清理。'),
    })
    return true
  },

  toggleFavorite(id) {
    // Routed through `updateInstance` so it persists: `favorite` is a real
    // manifest field, and a raw `set()` here meant the star silently
    // disappeared on the next launch.
    const current = get().byId(id)
    if (current) get().updateInstance(id, { favorite: !current.favorite })
  },

  dismissError(id) {
    if (get().stateOf(id).status !== 'error') return
    set({ states: { ...get().states, [id]: STOPPED } })
  },

  async measureDiskUsage() {
    const root = useSettingsStore.getState().root
    const sizes = await Promise.all(
      get().instances.map(async (i) => {
        try {
          return [i.id, await repository.measureDiskUsage(i)] as const
        } catch {
          return [i.id, undefined] as const
        }
      }),
    )
    if (useSettingsStore.getState().root !== root) return
    const measured = new Map(sizes)
    set({
      instances: get().instances.map((row) => {
        const diskUsage = measured.get(row.id)
        return diskUsage === undefined || diskUsage === row.diskUsage ? row : { ...row, diskUsage }
      }),
    })
  },

  /* ---------------- selectors ---------------- */

  byId: (id) => get().instances.find((i) => i.id === id),
  stateOf: (id) => get().states[id] ?? STOPPED,

  portsInUse: () => {
    const map = new Map<number, string>()
    for (const i of get().instances) {
      const s = get().stateOf(i.id)
      if (s.status === 'running' || s.status === 'starting' || s.status === 'stopping') {
        map.set(s.activePort ?? i.port, i.name)
      }
    }
    return map
  },

  suggestPort: () => {
    const taken = new Set([...get().instances.map((i) => i.port), ...get().portsInUse().keys()])
    return suggestWebPort(useSettingsStore.getState().portStart, taken)
  },

  runningCount: () =>
    get().instances.filter((i) => get().stateOf(i.id).status === 'running').length,
  hasPendingWrites: () => [...instanceWriters.values()].some((writer) => writer.busy),

  flushWrites: async () => { await Promise.all([...instanceWriters.values()].map((writer) => writer.flush())) },
  }
})

// Publish the seam (see storeRefs.ts): plugin actions read instance records
// and the lifecycle reads catalog state; the ref lets both directions stay
// synchronous without a static module cycle.
registerInstanceStore(() => useInstanceStore.getState())
