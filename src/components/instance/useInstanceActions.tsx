import { tr } from '@/i18n'
import { parseThrownError } from '@/lib/errorCodes'
import { useCallback, useMemo } from 'react'
import {
  Copy,
  FileOutput,
  FolderOpen,
  FlaskConical,
  MoreHorizontal,
  Package,
  Pencil,
  Shield,
  Camera,
  Download,
  Star,
  Trash2,
} from 'lucide-react'
import { IconButton, Menu, Tooltip, type MenuItem } from '@/components/ui'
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
import { useTrialWizardStore } from '@/features/trial/trialStore'
import { isInstanceLiveForSnapshot, type Instance } from '@/types/instance'

/**
 * Every surface that can act on an instance — card, detail header, quick
 * switcher — goes through here, so a "clone" started from a list behaves
 * exactly like one started from the detail page.
 */
export function useInstanceActions(instance: Instance | undefined) {
  const id = instance?.id
  const status = useInstanceStore((s) => (id ? (s.states[id]?.status ?? 'stopped') : 'stopped'))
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
      title: tr('复制当前环境'),
      label: tr('新实例名称'),
      defaultValue: tr('{0} 副本', instance.name),
      helper: tr('版本、Runtime、插件与配置会被完整复制，端口自动分配。'),
      confirmLabel: tr('复制'),
      validate: (v) =>
        !v.trim()
          ? tr('名称不能为空')
          : useInstanceStore.getState().instances.some((i) => i.name === v.trim())
            ? tr('已存在同名实例')
            : null,
    })
    if (name) await store.cloneInstance(instance.id, name)
  }, [instance])

  const rename = useCallback(async () => {
    if (!instance) return
    const store = useInstanceStore.getState()
    const ui = useUIStore.getState()
    const name = await ui.prompt({
      title: tr('重命名实例'),
      label: tr('实例名称'),
      defaultValue: instance.name,
      confirmLabel: tr('保存'),
      validate: (v) =>
        !v.trim()
          ? tr('名称不能为空')
          : useInstanceStore.getState().instances.some((i) => i.name === v.trim() && i.id !== instance.id)
            ? tr('已存在同名实例')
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
        title: tr('实例忙'),
        message: tr('请先停止实例（或等启动 / 停止结束），再执行删除。'),
      })
      return
    }
    // An external instance's DSH_HOME is the user's own directory, outside
    // PHL's tree — deletion can only ever mean "stop managing it" (spec §3.1).
    const external = instance.managementMode === 'external'
    const ok = ui.confirmDelete
      ? await ui.confirm({
          title: tr('删除实例「{0}」', instance.name),
          message: external
            ? tr('这是原地接入的实例：只会从 PHL 移除登记，你的 DSH_HOME 与其中所有内容都不会被动到。')
            : tr('该实例独占的 DSH_HOME、插件、Profile 与 workspace 都会被一并删除，且不可恢复。'),
          detail: instance.dshHome,
          tone: external ? 'default' : 'danger',
          confirmLabel: external ? tr('从 PHL 移除') : tr('永久删除'),
          typeToConfirm: external ? undefined : instance.name,
        })
      : true
    if (ok && await useInstanceStore.getState().deleteInstance(instance.id)) {
      const latestUi = useUIStore.getState()
      if (latestUi.route.name === 'instance' && latestUi.route.id === instance.id) {
        latestUi.navigate({ name: 'instances' })
      }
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
    useUIStore.getState().toast({ kind: 'info', title: tr('已复制访问地址'), message: url, duration: 2600 })
  }, [instance])

  const revealFolder = useCallback(() => {
    if (!instance) return
    const root = useSettingsStore.getState().root
    // 分隔符统一用 / 拼接（macOS/Linux 原生就是 /）；Windows 下 reveal_path
    // 会在拉起 explorer 前归一成 \ —— explorer 自己解析不了正斜杠路径。
    void revealPath([root, 'instances', instance.id].join('/')).catch((err) => {
      useUIStore.getState().toast({
        kind: 'error',
        title: tr('无法打开实例目录'),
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
        omitted.push(tr('凭据值，导入后需重新配置：{0}', report.credentials.join(tr('、'))))
      }
      if (report.machineOnly.length > 0) {
        omitted.push(tr('机器本地变量：{0}', report.machineOnly.join(tr('、'))))
      }
      const ok = await ui.confirm({
        title: tr('导出「{0}」', instance.name),
        message: tr('Bundle 携带实例配置与插件记录；插件文件不打包，导入后重新安装。'),
        detail:
          omitted.length > 0
            ? tr('以下内容不会写入 Bundle：{0}。', omitted.join(tr('；')))
            : undefined,
        confirmLabel: tr('导出'),
      })
      if (!ok) return
      const dest = await chooseSaveFile(tr('导出 PHL Bundle'), `${instance.name}.phl-bundle.json`, [
        { name: 'PHL Bundle', extensions: ['json'] },
      ])
      if (!dest) return
      const written = await exportInstanceBundle(instance.id, dest)
      ui.toast({
        kind: 'success',
        title: tr('已导出 Bundle'),
        message:
          written.credentials.length > 0
            ? tr('{0}（凭据值已省略：{1}）', dest, written.credentials.join(tr('、')))
            : dest,
      })
    } catch (err) {
      ui.toast({
        kind: 'error',
        title: tr('导出 Bundle 失败'),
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
        title: tr('导出「{0}」的实例模板', instance.name),
        message:
          tr('模板记录 DSH 版本、Runtime、非敏感设置与受管插件清单（精确版本与启停），可在技术信息中查看导出时记录的 engines.dsh 声明。不包含插件文件、会话、附件、工作区与凭据值——它是复现清单，不是备份。'),
        confirmLabel: tr('导出'),
      })
      if (!ok) return
      const dest = await chooseSaveFile(
        tr('导出实例模板'),
        `${instance.name}.phl-template.json`,
        [{ name: tr('PHL 实例模板'), extensions: ['json'] }],
      )
      if (!dest) return
      const file = await exportInstanceTemplate(instance.id, dest)
      const omitted =
        file.excludedPlugins.length > 0
          ? tr('（未携带 {0} 个非受管插件）', file.excludedPlugins.length)
          : ''
      ui.toast({
        kind: 'success',
        title: tr('已导出实例模板'),
        message: `${dest}${omitted}`,
      })
    } catch (err) {
      ui.toast({
        kind: 'error',
        title: tr('导出实例模板失败'),
        message: parseThrownError(err).message,
      })
    }
  }, [instance])

  const menuItems = useMemo<MenuItem[]>(() => {
    if (!instance || !id) return []
    // The backend gates these too (clone of an external home, snapshot
    // restore, plugin writes); the menu explains instead of letting the user
    // click into an error.
    const external = instance.managementMode === 'external'
    return [
      {
        id: 'favorite',
        label: instance.favorite ? tr('取消置顶') : tr('置顶'),
        icon: <Star size={13} />,
        onSelect: () => useInstanceStore.getState().toggleFavorite(id),
      },
      { id: 'rename', label: tr('重命名'), icon: <Pencil size={13} />, onSelect: rename },
      {
        id: 'copy',
        label: external ? tr('复制实例（原地接入不支持）') : tr('复制实例'),
        icon: <Copy size={13} />,
        disabled: external,
        children: [
          { id: 'clone', label: tr('复制当前环境'), icon: <Copy size={13} />, onSelect: clone },
          {
            id: 'trial', label: tr('复制并试用新版'), icon: <FlaskConical size={13} />,
            onSelect: () => useTrialWizardStore.getState().open(id),
          },
        ],
      },
      {
        id: 'snapshot',
        label: external ? tr('创建快照（原地接入不支持）') : tr('创建快照'),
        icon: <Camera size={13} />,
        disabled: external || isInstanceLiveForSnapshot(status),
        onSelect: snapshot,
      },
      {
        id: 'export',
        label: tr('导出实例'),
        icon: <FileOutput size={13} />,
        children: [
          { id: 'bundle', label: tr('配置与插件记录（Bundle）'), icon: <Package size={13} />, onSelect: exportBundle },
          { id: 'template', label: tr('可复用模板'), icon: <FileOutput size={13} />, onSelect: exportTemplate },
          {
            id: 'pack', label: tr('整合包（可选会话）'), icon: <Download size={13} />,
            onSelect: () => useUIStore.getState().push({ name: 'exportPack', id }),
          },
        ],
      },
      {
        id: 'folder',
        label: tr('打开实例目录'),
        icon: <FolderOpen size={13} />,
        separated: true,
        onSelect: revealFolder,
      },
      ...(isDesktop ? [{
        id: 'troubleshoot',
        label: tr('故障排查'),
        icon: <Shield size={13} />,
        disabled: status !== 'stopped' && status !== 'error',
        onSelect: async () => {
          const confirmed = await useUIStore.getState().confirm({
            title: tr('故障排查 ·') + ' ' + instance.name,
            message: tr('以安全模式启动，使用 DSH 随包组件、临时设置和独立工作目录。原配置和插件开关保持不变。'),
            detail: tr('停止后会清理临时目录及本次会话。'),
            confirmLabel: tr('以安全模式启动'),
          })
          if (confirmed) await startSafeMode()
        },
      }] : []),
      {
        id: 'delete',
        label: external ? tr('移除实例登记') : tr('删除实例'),
        disabled: status !== 'stopped' && status !== 'error',
        icon: <Trash2 size={13} />,
        danger: true,
        separated: true,
        onSelect: remove,
      },
    ]
  }, [instance, id, status, rename, clone, snapshot, remove, revealFolder, exportBundle, exportTemplate, startSafeMode])

  return {
    snapshot,
    copyPort,
    revealFolder,
    openWebUI,
    openWebUIInBrowser,
    startSafeMode,
    menuItems,
  }
}

export function InstanceMenu({ items, detail = false }: { items: MenuItem[]; detail?: boolean }) {
  return (
    <Menu
      width={224}
      items={items}
      trigger={({ toggle, menuProps }) => (
        <Tooltip content={tr('更多操作')} side={detail ? 'bottom' : 'top'}>
          <IconButton
            label={tr('更多操作')}
            size={detail ? 'lg' : 'sm'}
            variant={detail ? 'secondary' : 'ghost'}
            onClick={toggle}
            {...menuProps}
          >
            <MoreHorizontal size={detail ? 15 : 14} />
          </IconButton>
        </Tooltip>
      )}
    />
  )
}
