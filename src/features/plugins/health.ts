export const PLUGIN_HEALTH_LABELS = {
  'profile-unavailable': '配置目录不可用',
  'profile-config-invalid': '配置格式错误',
  'profile-config-unreadable': '配置无法读取',
  'half-registered': '半注册',
  'declared-but-broken': '登记损坏',
  'orphan-dir': '未登记残留',
  'version-mismatch': '版本不一致',
  'transaction-residue': '安装事务残留',
  'transaction-journal-unreadable': '安装事务记录无法读取',
  'known-conflict': '已知冲突',
} as const

export const PLUGIN_REPAIR_LABELS = {
  'recover-transaction': '恢复安装事务',
  'disable-conflicts': '停用冲突插件',
} as const

export type PluginRepairAction = keyof typeof PLUGIN_REPAIR_LABELS

export function isPluginRepairAction(action: string | null): action is PluginRepairAction {
  return action !== null && Object.hasOwn(PLUGIN_REPAIR_LABELS, action)
}
