import { parseThrownError } from '@/lib/errorCodes'
import { useCallback, useMemo } from 'react'
import {
  ArrowUpRight,
  Copy,
  FileOutput,
  FolderOpen,
  FlaskConical,
  GitCompare,
  Package,
  Pencil,
  Play,
  Shield,
  Square,
  Camera,
  Download,
  Globe,
  Star,
  Trash2,
  ExternalLink,
} from 'lucide-react'
import type { MenuItem } from '@/components/ui'
import {
  chooseSaveFile,
  exportInstanceBundle,
  exportInstanceTemplate,
  isDesktop,

  openExternal,
  previewInstanceExport,
  revealPath,
} from '@/lib/desktop'
import { useSettingsStore } from '@/stores/settingsStore'
import { useInstanceStore, useUIStore } from '@/stores'
import { useEnvCompareStore } from '@/features/environment/compareStore'
import { useTrialWizardStore } from '@/features/trial/trialStore'
import type { Instance } from '@/types'

/**
 * Every surface that can act on an instance — card, detail header, quick
 * switcher — goes through here, so a "clone" started from a list behaves
 * exactly like one started from the detail page.
 */
export function useInstanceActions(instance: Instance | undefined) {
  const id = instance?.id
  const status = useInstanceStore((s) => (id ? (s.states[id]?.status ?? 'stopped') : 'stopped'))
  // Card and detail page share this menu. The route subscription is what
  // re-renders the card list when navigation happens, so the 查看详情 entry
  // can hide itself on the page that already *is* the detail.
  const onDetailPage = useUIStore((s) => s.route.name === 'instance' && s.route.id === id)

  const startSafeMode = useCallback(async () => {
    if (!id || !isDesktop) return
    const lifecycle = useInstanceStore.getState()
    const state = lifecycle.stateOf(id)
    if (state.status === 'running' && state.lastWebuiError && !state.safeMode) {
      if (!(await lifecycle.stop(id))) return
    } else if (state.status !== 'stopped' && state.status !== 'error') {
      return
    }
    await lifecycle.launch(id, { safeMode: true })
  }, [id])

  const clone = useCallback(async () => {
    if (!instance) return
    const store = useInstanceStore.getState()
    const ui = useUIStore.getState()
    const name = await ui.prompt({
      title: '克隆实例',
      label: '新实例名称',
      defaultValue: `${instance.name} Copy`,
      helper: '版本、Runtime、插件与配置会被完整复制，端口自动分配。',
      confirmLabel: '克隆',
      validate: (v) =>
        !v.trim()
          ? '名称不能为空'
          : useInstanceStore.getState().instances.some((i) => i.name === v.trim())
            ? '已存在同名实例'
            : null,
    })
    if (name) await store.cloneInstance(instance.id, name)
  }, [instance])

  const rename = useCallback(async () => {
    if (!instance) return
    const store = useInstanceStore.getState()
    const ui = useUIStore.getState()
    const name = await ui.prompt({
      title: '重命名实例',
      label: '实例名称',
      defaultValue: instance.name,
      confirmLabel: '保存',
      validate: (v) =>
        !v.trim()
          ? '名称不能为空'
          : useInstanceStore.getState().instances.some((i) => i.name === v.trim() && i.id !== instance.id)
            ? '已存在同名实例'
            : null,
    })
    if (name) store.updateInstance(instance.id, { name })
  }, [instance])

  const remove = useCallback(async () => {
    if (!instance) return
    const store = useInstanceStore.getState()
    const ui = useUIStore.getState()
    const currentStatus = store.stateOf(instance.id).status
    // starting/stopping 也不放行：删除会和正在中止的启动过程赛跑。
    if (currentStatus !== 'stopped' && currentStatus !== 'error') {
      ui.toast({
        kind: 'warn',
        title: '实例忙',
        message: '请先停止实例（或等启动 / 停止结束），再执行删除。',
      })
      return
    }
    // An external instance's DSH_HOME is the user's own directory, outside
    // PHL's tree — deletion can only ever mean "stop managing it" (spec §3.1).
    const external = instance.managementMode === 'external'
    const ok = ui.confirmDelete
      ? await ui.confirm({
          title: `删除实例「${instance.name}」`,
          message: external
            ? '这是原地接入的实例：只会从 PHL 移除登记，你的 DSH_HOME 与其中所有内容都不会被动到。'
            : '该实例独占的 DSH_HOME、插件、Profile 与 workspace 都会被一并删除，且不可恢复。',
          detail: instance.dshHome,
          tone: external ? 'default' : 'danger',
          confirmLabel: external ? '从 PHL 移除' : '永久删除',
          typeToConfirm: external ? undefined : instance.name,
        })
      : true
    if (ok) {
      const latestUi = useUIStore.getState()
      if (latestUi.route.name === 'instance' && latestUi.route.id === instance.id) {
        latestUi.navigate({ name: 'instances' })
      }
      await useInstanceStore.getState().deleteInstance(instance.id)
    }
  }, [instance])

  /** Snapshot creation and progress are owned by the instance store. */
  const snapshot = useCallback(async () => {
    if (!instance || !id) return
    await useInstanceStore.getState().createSnapshot(id)
  }, [instance, id])

  const copyPort = useCallback(() => {
    if (!instance) return
    const url = webUrl()
    void navigator.clipboard?.writeText(url)
    useUIStore.getState().toast({ kind: 'info', title: '已复制访问地址', message: url, duration: 2600 })
  }, [instance])

  const revealFolder = useCallback(() => {
    if (!instance) return
    const root = useSettingsStore.getState().root
    // 分隔符统一用 / 拼接（macOS/Linux 原生就是 /）；Windows 下 reveal_path
    // 会在拉起 explorer 前归一成 \ —— explorer 自己解析不了正斜杠路径。
    void revealPath([root, 'instances', instance.id].join('/')).catch((err) => {
      useUIStore.getState().toast({
        kind: 'error',
        title: '无法打开实例目录',
        message: parseThrownError(err).message,
      })
    })
  }, [instance])

  const webUrl = (): string => {
    // The launch-captured URL carries DSH's per-boot auth token; the bare
    // host:port only works if the log line was never found.
    const state = useInstanceStore.getState().stateOf(instance!.id)
    return state.webUrl ?? `http://localhost:${state.activePort ?? instance!.port}`
  }

  /** The single "打开 WebUI" entry: embedded window per instance (browser
   * build and backend refusal fall back to a system browser — see
   * `openDshWebUi`). Menus that need the browser specifically say so. */
  const openWebUI = useCallback(() => {
    if (!instance) return
    // Through the store action: it owns the "window, browser, or a toast"
    // contract, so the menu and the launch toast cannot diverge.
    void useInstanceStore.getState().openWebUi(instance.id)
  }, [instance])

  const openWebUIInBrowser = useCallback(() => {
    if (!instance) return
    void openExternal(webUrl())
  }, [instance])

  const exportBundle = useCallback(async () => {
    if (!instance) return
    const ui = useUIStore.getState()
    try {
      // The preview is the promise: exactly these fields stay out of the
      // file, so sharing it is a decision the user makes with full knowledge.
      const report = await previewInstanceExport(instance.id)
      const omitted: string[] = []
      if (report.credentials.length > 0) {
        omitted.push(`凭据值，导入后需重新配置：${report.credentials.join('、')}`)
      }
      if (report.machineOnly.length > 0) {
        omitted.push(`机器本地变量：${report.machineOnly.join('、')}`)
      }
      const ok = await ui.confirm({
        title: `导出「${instance.name}」`,
        message: 'Bundle 携带实例配置与插件记录；插件文件不打包，导入后重新安装。',
        detail:
          omitted.length > 0
            ? `以下内容不会写入 Bundle：${omitted.join('；')}。`
            : undefined,
        confirmLabel: '导出',
      })
      if (!ok) return
      const dest = await chooseSaveFile('导出 PHL Bundle', `${instance.name}.phl-bundle.json`, [
        { name: 'PHL Bundle', extensions: ['json'] },
      ])
      if (!dest) return
      const written = await exportInstanceBundle(instance.id, dest)
      ui.toast({
        kind: 'success',
        title: '已导出 Bundle',
        message:
          written.credentials.length > 0
            ? `${dest}（凭据值已省略：${written.credentials.join('、')}）`
            : dest,
      })
    } catch (err) {
      ui.toast({
        kind: 'error',
        title: '导出 Bundle 失败',
        message: parseThrownError(err).message,
      })
    }
  }, [instance])

  /** Issue #13: distill this instance into a reusable environment template —
   *  a reproduction list (versions, runtime, non-sensitive settings, the
   *  managed plugin list), explicitly NOT a backup. */
  const exportTemplate = useCallback(async () => {
    if (!instance) return
    const ui = useUIStore.getState()
    try {
      const ok = await ui.confirm({
        title: `导出「${instance.name}」的实例模板`,
        message:
          '模板记录 DSH 版本、Runtime、非敏感设置与受管插件清单（精确版本与启停），可在技术信息中查看导出时记录的 engines.dsh 声明。不包含插件文件、会话、附件、工作区与凭据值——它是复现清单，不是备份。',
        confirmLabel: '导出',
      })
      if (!ok) return
      const dest = await chooseSaveFile(
        '导出实例模板',
        `${instance.name}.phl-template.json`,
        [{ name: 'PHL 实例模板', extensions: ['json'] }],
      )
      if (!dest) return
      const file = await exportInstanceTemplate(instance.id, dest)
      const omitted =
        file.excludedPlugins.length > 0
          ? `（未携带 ${file.excludedPlugins.length} 个非受管插件）`
          : ''
      ui.toast({
        kind: 'success',
        title: '已导出实例模板',
        message: `${dest}${omitted}`,
      })
    } catch (err) {
      ui.toast({
        kind: 'error',
        title: '导出实例模板失败',
        message: parseThrownError(err).message,
      })
    }
  }, [instance])

  const menuItems = useMemo<MenuItem[]>(() => {
    if (!instance || !id) return []
    const running = status === 'running'
    // The backend gates these too (clone of an external home, snapshot
    // restore, plugin writes); the menu explains instead of letting the user
    // click into an error.
    const external = instance.managementMode === 'external'
    return [
      {
        id: 'toggle',
        label: running ? '停止实例' : '启动实例',
        icon: running ? <Square size={13} /> : <Play size={13} />,
        onSelect: () => useInstanceStore.getState().toggle(id),
      },
      {
        id: 'open',
        label: '打开 WebUI',
        icon: <ExternalLink size={13} />,
        disabled: !running,
        onSelect: openWebUI,
      },
      {
        id: 'open-browser',
        label: '在浏览器中打开',
        icon: <Globe size={13} />,
        disabled: !running,
        onSelect: openWebUIInBrowser,
      },
      ...(onDetailPage
        ? []
        : [
            {
              id: 'detail',
              label: '查看详情',
              icon: <ArrowUpRight size={13} />,
              onSelect: () => useUIStore.getState().push({ name: 'instance', id }),
            },
          ]),
      {
        id: 'favorite',
        label: instance.favorite ? '取消置顶' : '置顶',
        icon: <Star size={13} />,
        separated: true,
        onSelect: () => useInstanceStore.getState().toggleFavorite(id),
      },
      { id: 'rename', label: '重命名', icon: <Pencil size={13} />, onSelect: rename },
      {
        id: 'clone',
        label: external ? '克隆实例（原地接入不支持）' : '克隆实例',
        icon: <Copy size={13} />,
        disabled: external,
        onSelect: clone,
      },
      {
        id: 'trial',
        label: '复制并试用新版',
        icon: <FlaskConical size={13} />,
        disabled: external,
        onSelect: () => useTrialWizardStore.getState().open(id),
      },
      {
        id: 'compare-env',
        label: '比较环境',
        icon: <GitCompare size={13} />,
        onSelect: () => useEnvCompareStore.getState().open(id),
      },
      { id: 'export', label: '导出 Bundle', icon: <Package size={13} />, onSelect: exportBundle },
      {
        id: 'export-template',
        label: '导出实例模板',
        icon: <FileOutput size={13} />,
        onSelect: exportTemplate,
      },
      {
        id: 'export-pack',
        label: '导出整合包',
        icon: <Download size={13} />,
        onSelect: () => useUIStore.getState().push({ name: 'exportPack', id }),
      },
      {
        id: 'snapshot',
        label: external ? '创建快照（原地接入不支持）' : '创建快照',
        icon: <Camera size={13} />,
        disabled: external,
        onSelect: snapshot,
      },
      {
        id: 'folder',
        label: '打开实例目录',
        icon: <FolderOpen size={13} />,
        separated: true,
        onSelect: revealFolder,
      },
      ...(isDesktop ? [{
        id: 'troubleshoot',
        label: '故障排查',
        icon: <Shield size={13} />,
        disabled: status !== 'stopped' && status !== 'error',
        onSelect: async () => {
          const confirmed = await useUIStore.getState().confirm({
            title: '故障排查 · ' + instance.name,
            message: '以安全模式启动，使用 DSH 随包组件、临时设置和独立工作目录。原配置和插件开关保持不变。',
            detail: '停止后会清理临时目录及本次会话。',
            confirmLabel: '以安全模式启动',
          })
          if (confirmed) await startSafeMode()
        },
      }] : []),
      {
        id: 'delete',
        label: '删除实例',
        icon: <Trash2 size={13} />,
        danger: true,
        separated: true,
        onSelect: remove,
      },
    ]
  }, [instance, id, status, onDetailPage, rename, clone, snapshot, remove, revealFolder, openWebUI, openWebUIInBrowser, exportBundle, exportTemplate, startSafeMode])

  return {
    clone,
    rename,
    remove,
    snapshot,
    copyPort,
    revealFolder,
    openWebUI,
    openWebUIInBrowser,
    startSafeMode,
    exportBundle,
    menuItems,
  }
}
