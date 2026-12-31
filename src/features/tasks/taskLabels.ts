import { reportText } from '@/i18n/reports'
import { tr } from '@/i18n'
/**
 * The task centre's label layer (O-10 / audit P3-8, P3-9). Kept out of the
 * component so a node-environment test can import it — and so a kind added
 * in Rust (`guarded(..., "kind", ...)`) has exactly one map to extend,
 * enforced by `taskLabels.test.ts` enumerating every `guarded` call in the
 * Rust sources.
 */
import type { TaskInfo } from '@/lib/desktop'

type PhaseView = Pick<TaskInfo, 'phase' | 'cancelRequested' | 'state'>

/**
 * The directories a data-root migration moves, keyed by the token the
 * backend pastes into `set_phase` (forward: the bare kind; undo:
 * `撤销 <kind>`). ONE table for both spellings — the earlier per-string
 * enumeration was what this file exists to end.
 */
export const DIRECTORY_LABEL: Record<string, string> = {
  get instances() { return tr('实例目录') },
  get versions() { return tr('版本目录') },
  get runtimes() { return tr('Runtime 目录') },
  get config() { return tr('配置目录') },
  get cache() { return tr('缓存目录') },
}

export const KIND_LABEL: Record<string, string> = {
  get 'plugin-install'() { return tr('安装插件') },
  get 'plugin-uninstall'() { return tr('卸载插件') },
  get 'plugin-toggle'() { return tr('插件开关') },
  get 'plugin-matrix'() { return tr('插件批量启停') },
  get 'plugin-health-repair'() { return tr('插件体检修复') },
  get 'instance-create'() { return tr('创建实例') },
  get 'instance-save'() { return tr('保存实例') },
  get 'instance-delete'() { return tr('删除实例') },
  get 'instance-clone'() { return tr('克隆实例') },
  get 'instance-repair'() { return tr('修复实例') },
  get 'snapshot-create'() { return tr('创建快照') },
  get 'snapshot-restore'() { return tr('恢复快照') },
  get 'snapshot-delete'() { return tr('删除快照') },
  get 'bundle-import'() { return tr('导入 Bundle') },
  get 'version-install'() { return tr('安装 DSH 版本') },
  get 'version-remove'() { return tr('删除 DSH 版本') },
  get 'runtime-install'() { return tr('安装 Runtime') },
  get 'runtime-remove'() { return tr('删除 Runtime') },
  get 'runtime-convert'() { return tr('转换 Runtime 绑定') },
  get 'trial-create'() { return tr('创建试升级副本') },
  get 'community-pack-install'() { return tr('安装社区整合包') },
  get 'pack-dependencies'() { return tr('安装整合包依赖') },
  get 'root-migration'() { return tr('迁移数据目录') },
  get 'root-set'() { return tr('更改数据目录') },
  get 'root-migration-finish'() { return tr('完成目录迁移') },
  get 'root-migration-undo'() { return tr('撤销目录迁移') },
  get adopt() { return tr('接入本机 DSH') },
  get 'pack-export'() { return tr('导出整合包') },
  get 'pack-install'() { return tr('安装整合包') },
  get 'session-copy'() { return tr('迁移会话') },
  get 'cache-clear'() { return tr('清理下载缓存') },
}

export const PHASE_LABEL: Record<string, string> = {
  get started() { return tr('准备中') },
  get resolving() { return tr('解析来源') },
  get downloading() { return tr('下载中') },
  get verifying() { return tr('校验完整性') },
  get extracting() { return tr('解压中') },
  get 'installing-deps'() { return tr('安装依赖') },
  get checking() { return tr('健康检查') },
  get committing() { return tr('提交变更') },
  get removing() { return tr('删除目录') },
  get copying() { return tr('复制文件') },
  get moving() { return tr('搬迁') },
  get committed() { return tr('提交完成') },
}

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind
}

/**
 * Localise a phase token without enumerating every compound string the
 * backend can produce: fixed tokens first, then the migration directory
 * phases (forward = bare kind, undo = `撤销 <kind>`), then legacy Chinese
 * pack installation phases. A token with no mapping shows verbatim — the test
 * below fails first when Rust adds one without a label.
 */
export function phaseText(t: PhaseView): string {
  if (t.cancelRequested && t.state === 'running') return tr('正在取消…')
  const direct = PHASE_LABEL[t.phase]
  if (direct) return direct
  const directory = DIRECTORY_LABEL[t.phase]
  if (directory) return tr('搬运{0}', directory)
  const undo = /^撤销\s+(\S+)$/.exec(t.phase)
  if (undo) {
    const dir = DIRECTORY_LABEL[undo[1]]
    if (dir) return tr('撤销{0}', dir)
  }
  return reportText(t.phase)
}
