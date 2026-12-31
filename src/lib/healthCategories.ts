import { tr } from '@/i18n'
/**
 * Display labels for the verify report's check categories (audit C-14).
 * Keep backend tokens (`dsh`, `manifest`, …) separate from display labels.
 * `healthCategories.test.ts` enumerates every `VerifyCheck::` construction
 * in `src-tauri/src/verify.rs` and fails when a token lacks a label here,
 * so this map cannot silently fall behind the backend.
 */

export const CATEGORY_LABEL: Record<string, string> = {
  get manifest() { return tr('实例清单') },
  get dsh() { return tr('DSH 程序') },
  runtime: 'Runtime',
  get config() { return tr('配置文件') },
  get plugins() { return tr('插件配置') },
  get api() { return tr('API 配置') },
  get launch() { return tr('启动条件') },
}

export function categoryLabel(category: string): string {
  return CATEGORY_LABEL[category] ?? category
}

/**
 * Display labels for repair actions, on the same principle as the categories
 * above: the report's `repairAction` tokens used to render verbatim ("已修复：
 * recreate-workspace"), which reads as a code identifier in the middle of a
 * sentence. `healthCategories.test.ts` enumerates every action literal the
 * backend can emit, so this map cannot fall behind either.
 */
export const REPAIR_ACTION_LABEL: Record<string, string> = {
  get 'recreate-workspace'() { return tr('重建 workspace 目录') },
  get 'recreate-skeleton'() { return tr('重建实例目录骨架') },
  get 'cleanup-txn'() { return tr('清理中断的安装残留') },
  get 'disable-conflicting-plugins'() { return tr('关闭已知会让 DSH 出问题的插件') },
  get 'install-version'() { return tr('安装 DSH 版本') },
  get 'reinstall-version'() { return tr('重装 DSH 版本') },
  get 'install-runtime'() { return tr('安装 Runtime') },
  get 'prepare-pack-dependencies'() { return tr('重试整合包依赖安装') },
  get 'reimport-pack'() { return tr('重新导入整合包') },
  get 'reinstall-runtime'() { return tr('重装 Runtime') },
}

export function repairActionLabel(action: string): string {
  return REPAIR_ACTION_LABEL[action] ?? action
}
