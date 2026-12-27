import type { Instance } from '@/types'

/**
 * Default location for PHL's own data. Not the install directory — see the
 * note on `DEFAULT_ROOT` in `stores/settingsStore.ts`.
 */
export const PHL_ROOT = 'C:\\Users\\dev\\AppData\\Local\\PHL'

/** Fresh install: no instances exist yet. */
export const instanceSeed: Instance[] = []

/** Locally linked plugins that have no registry entry. */
export const linkedPluginNames: Record<string, string> = {
  'routing-lab-local': 'routing-lab (本地链接)',
  'my-tool-bridge': 'my-tool-bridge (本地链接)',
}
