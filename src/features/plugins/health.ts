import { tr } from '@/i18n'
export const PLUGIN_HEALTH_LABELS = {
  get 'profile-unavailable'() { return tr('配置目录不可用') },
  get 'profile-config-invalid'() { return tr('配置格式错误') },
  get 'profile-config-unreadable'() { return tr('配置无法读取') },
  get 'half-registered'() { return tr('半注册') },
  get 'declared-but-broken'() { return tr('登记损坏') },
  get 'orphan-dir'() { return tr('未登记残留') },
  get 'version-mismatch'() { return tr('版本不一致') },
  get 'transaction-residue'() { return tr('安装事务残留') },
  get 'transaction-journal-unreadable'() { return tr('安装事务记录无法读取') },
  get 'known-conflict'() { return tr('已知冲突') },
} as const

export const PLUGIN_REPAIR_LABELS = {
  get 'recover-transaction'() { return tr('恢复安装事务') },
  get 'disable-conflicts'() { return tr('停用冲突插件') },
} as const

export type PluginRepairAction = keyof typeof PLUGIN_REPAIR_LABELS

export function isPluginRepairAction(action: string | null): action is PluginRepairAction {
  return action !== null && Object.hasOwn(PLUGIN_REPAIR_LABELS, action)
}
