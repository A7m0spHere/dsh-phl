import { tr } from '@/i18n'
import type { Runtime } from '@/types'

export const runtimeSeed: Runtime[] = [
  {
    id: 'node-24.4.1',
    name: 'Node 24',
    major: 24,
    version: '24.4.1',
    lts: false,
    size: 32_400_000,
    state: { kind: 'available' },
  },
  {
    id: 'node-22.11.0',
    name: 'Node 22',
    major: 22,
    version: '22.11.0',
    codename: 'Jod',
    lts: true,
    size: 31_800_000,
    state: { kind: 'available' },
  },
  {
    id: 'node-20.18.1',
    name: 'Node 20',
    major: 20,
    version: '20.18.1',
    codename: 'Iron',
    lts: true,
    size: 30_600_000,
    state: { kind: 'available' },
  },
  {
    id: 'node-18.20.5',
    name: 'Node 18',
    major: 18,
    version: '18.20.5',
    codename: 'Hydrogen',
    lts: true,
    size: 29_100_000,
    state: { kind: 'available' },
  },
  {
    id: 'node-system',
    get name() { return tr('系统 Node') },
    major: 22,
    version: '22.9.0',
    lts: false,
    size: 0,
    system: true,
    state: { kind: 'installed', installedAt: '2026-01-01T00:00:00Z' },
  },
]
