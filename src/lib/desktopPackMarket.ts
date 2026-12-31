import { tr } from '@/i18n'
import { invoke } from '@tauri-apps/api/core'
import { isDesktop } from './desktopCore'
import type { CommunityPackPreview } from './desktopPack'

export interface MarketPack {
  id: string
  displayName: string
  publisher: string
  version: string
  dshVersion: string | null
  sha256: string
  size: number
}

export interface MarketCatalog {
  packs: MarketPack[]
  excluded: number
}

export async function listPackMarket(): Promise<MarketCatalog> {
  if (!isDesktop) throw new Error(tr('仅桌面端可浏览整合包目录'))
  return invoke<MarketCatalog>('list_pack_market')
}

export async function stagePackMarket(pack: MarketPack): Promise<{ path: string; preview: CommunityPackPreview }> {
  if (!isDesktop) throw new Error(tr('仅桌面端可下载并预览整合包'))
  return invoke('stage_pack_market', { id: pack.id, version: pack.version, sha256: pack.sha256 })
}
