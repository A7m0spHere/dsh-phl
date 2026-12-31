import type { Language } from '@/i18n'
import { invoke } from '@tauri-apps/api/core'
import { currentWindow, isDesktop, type Unlisten } from './desktopCore'

export async function hideToTray(): Promise<boolean> {
  return isDesktop && await invoke<boolean>('hide_to_tray')
}

export async function updateTray(running: number, busy: boolean, language: Language): Promise<void> {
  if (isDesktop) await invoke('update_tray', { running, busy, language })
}

export async function onTrayRequest(handler: (action: 'view' | 'stop') => void): Promise<Unlisten> {
  if (!isDesktop) return () => {}
  return currentWindow().listen<'view' | 'stop'>('phl://tray-request', ({ payload }) => handler(payload))
}

export async function loginStartupEnabled(): Promise<boolean> {
  return isDesktop && await invoke<boolean>('plugin:autostart|is_enabled')
}

export async function setLoginStartup(enabled: boolean): Promise<boolean> {
  if (!isDesktop) return false
  if (enabled) await invoke('plugin:autostart|enable')
  else await invoke('plugin:autostart|disable')
  return loginStartupEnabled()
}
