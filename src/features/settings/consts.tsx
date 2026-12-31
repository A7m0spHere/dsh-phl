import { tr } from '@/i18n'
/** Settings navigation model and storage presets. */
import { type ReactNode } from 'react'
import { Download, HardDrive, Info, Keyboard, Palette, Settings2, SlidersHorizontal, Stethoscope } from 'lucide-react'
import { type SettingsSection } from '@/stores'

export const SECTIONS: { id: SettingsSection; label: string; icon: ReactNode }[] = [
  { id: 'general', get label() { return tr('通用') }, icon: <Settings2 size={13} /> },
  { id: 'downloads', get label() { return tr('下载') }, icon: <Download size={13} /> },
  { id: 'appearance', get label() { return tr('外观') }, icon: <Palette size={13} /> },
  { id: 'shortcuts', get label() { return tr('快捷键') }, icon: <Keyboard size={13} /> },
  { id: 'storage', get label() { return tr('存储') }, icon: <HardDrive size={13} /> },
  { id: 'diagnostics', get label() { return tr('诊断') }, icon: <Stethoscope size={13} /> },
  { id: 'advanced', get label() { return tr('高级') }, icon: <SlidersHorizontal size={13} /> },
  { id: 'about', get label() { return tr('关于') }, icon: <Info size={13} /> },
]

/**
 * Common places to park a multi-gigabyte data directory.
 *
 * No "user directory" preset: the only correct value for it is whatever
 * `defaultRoot()` resolves on this machine, and the hardcoded placeholder
 * that used to sit here pointed the app at a nonexistent user's AppData once
 * the root started driving real file operations.
 */
export const ROOT_PRESETS = [
  { label: 'D:\\PHL', path: 'D:\\PHL' },
  { label: 'E:\\PHL', path: 'E:\\PHL' },
]

export const MOVE_KIND_LABELS: Record<string, string> = {
  get instances() { return tr('实例目录') },
  get versions() { return tr('DSH 版本') },
  runtimes: 'Node Runtime',
  get cache() { return tr('下载缓存') },
}
