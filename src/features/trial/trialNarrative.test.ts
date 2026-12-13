import { describe, expect, it } from 'vitest'
import type { DshVersion, Instance, PluginEngineCompat, Runtime } from '@/types'
import {
  apiSourceLabel,
  classifyPluginCompat,
  compareSemver,
  pickDefaultTrialInstance,
  pickTrialUpgradeCandidate,
  summarizeTrialChanges,
} from './trialNarrative'

function makeVersion(name: string, installed = true, releasedAt = '2026-09-01'): DshVersion {
  return {
    id: `dsh-${name}`,
    name,
    channel: name.includes('-') ? 'rc' : 'stable',
    releasedAt,
    size: 0,
    requiresNode: [22],
    notes: [],
    state: installed
      ? { kind: 'installed', installedAt: '2026-09-01', installHealth: 'healthy', skippedDependencies: [] }
      : { kind: 'available' },
  }
}

function makeInstance(overrides: Partial<Instance> & { id: string; name: string }): Instance {
  return {
    kind: 'development',
    hue: 0,
    versionId: 'dsh-0.1.5',
    runtimeId: 'node-22',
    port: 8000,
    autoPort: false,
    dshHome: '/tmp/home',
    workspace: '/tmp/ws',
    profile: 'web',
    plugins: [],
    createdAt: '2026-09-01T00:00:00Z',
    totalRuntime: 0,
    diskUsage: 0,
    env: {},
    args: [],
    snapshots: [],
    managementMode: 'managed-copy',
    ...overrides,
  }
}

describe('compareSemver', () => {
  it('orders stable releases, prereleases and numeric identifiers properly', () => {
    expect(compareSemver('0.2.0', '0.1.9')!).toBeGreaterThan(0)
    expect(compareSemver('0.1.7', '0.1.7-rc.2')!).toBeGreaterThan(0)
    expect(compareSemver('0.1.7-rc.10', '0.1.7-rc.2')!).toBeGreaterThan(0)
    expect(compareSemver('0.1.7', '0.1.7')).toBe(0)
    expect(compareSemver('0.1.5', '0.1.7')!).toBeLessThan(0)
  })

  it('returns null for non-semver identifiers instead of guessing', () => {
    expect(compareSemver('main-snapshot', '0.1.7')).toBeNull()
    expect(compareSemver('0.1.7', 'custom')).toBeNull()
  })
})

describe('trial source & upgrade candidate selection', () => {
  it('picks the focused managed instance with the newest installed newer version', () => {
    const versions = [
      makeVersion('0.1.5', true),
      makeVersion('0.1.7-rc.2', true),
      makeVersion('0.2.0', false), // not installed yet — must not be suggested
    ]
    const instances = [
      makeInstance({ id: 'ext', name: '外部', managementMode: 'external', versionId: 'dsh-0.1.5' }),
      makeInstance({ id: 'older', name: '旧环境', versionId: 'dsh-0.1.5', lastRunAt: '2026-09-02T00:00:00Z' }),
      makeInstance({ id: 'focused', name: '主力', versionId: 'dsh-0.1.5', lastRunAt: '2026-09-01T00:00:00Z' }),
    ]

    const candidate = pickTrialUpgradeCandidate(instances, versions, 'focused')
    expect(candidate?.instance.id).toBe('focused')
    expect(candidate?.currentVersion.name).toBe('0.1.5')
    expect(candidate?.targetVersion.name).toBe('0.1.7-rc.2')
  })

  it('returns null when only one version is installed or all managed instances are already on the newest installed', () => {
    const single = [makeVersion('0.1.7', true), makeVersion('0.2.0', false)]
    const inst = [makeInstance({ id: 'a', name: '主力', versionId: 'dsh-0.1.7' })]
    expect(pickTrialUpgradeCandidate(inst, single, 'a')).toBeNull()

    const alreadyLatest = [makeVersion('0.1.5', true), makeVersion('0.1.7', true)]
    expect(pickTrialUpgradeCandidate(inst, alreadyLatest, 'a')).toBeNull()
  })

  it('ignores external instances for both upgrade candidates and default trial source', () => {
    const versions = [makeVersion('0.1.5', true), makeVersion('0.1.7', true)]
    const instances = [
      makeInstance({ id: 'ext', name: '原地接入', managementMode: 'external', versionId: 'dsh-0.1.5' }),
    ]
    expect(pickTrialUpgradeCandidate(instances, versions, 'ext')).toBeNull()
    expect(pickDefaultTrialInstance(instances, 'ext')).toBeNull()
  })

  it('prefers focused, then favorite, then most recently run managed instance as default source', () => {
    const instances = [
      makeInstance({ id: 'a', name: 'A', lastRunAt: '2026-09-01T00:00:00Z' }),
      makeInstance({ id: 'b', name: 'B', favorite: true, lastRunAt: '2026-09-01T00:00:00Z' }),
      makeInstance({ id: 'c', name: 'C', lastRunAt: '2026-09-05T00:00:00Z' }),
    ]
    expect(pickDefaultTrialInstance(instances, 'a')?.id).toBe('a')
    expect(pickDefaultTrialInstance(instances, null)?.id).toBe('b')
  })
})

describe('classifyPluginCompat', () => {
  it('separates confirmed, incompatible, and unknown (including undeclared engineRange)', () => {
    const items: PluginEngineCompat[] = [
      {
        pluginId: 'p1',
        registryId: 'dsh-plugin-ok',
        installedVersion: '1.0.0',
        engineRange: '>=0.1.5',
        verdict: 'compatible',
        reason: '满足范围',
      },
      {
        pluginId: 'p2',
        registryId: 'dsh-plugin-bad',
        installedVersion: '1.0.0',
        engineRange: '<0.1.6',
        verdict: 'incompatible',
        reason: '超出范围',
      },
      {
        pluginId: 'p3',
        registryId: 'dsh-plugin-undeclared',
        installedVersion: '1.0.0',
        engineRange: null,
        verdict: 'compatible', // even if legacy verdict says compatible, null engineRange stays unknown
        reason: '未声明',
      },
      {
        pluginId: 'p4',
        registryId: 'dsh-plugin-unparsable',
        installedVersion: '1.0.0',
        engineRange: 'weird-range',
        verdict: 'unknown',
        reason: '无法解析',
      },
    ]

    const buckets = classifyPluginCompat(items)
    expect(buckets.confirmed.map((p) => p.registryId)).toEqual(['dsh-plugin-ok'])
    expect(buckets.incompatible.map((p) => p.registryId)).toEqual(['dsh-plugin-bad'])
    expect(buckets.unknown.map((p) => p.registryId)).toEqual([
      'dsh-plugin-undeclared',
      'dsh-plugin-unparsable',
    ])
  })
})

describe('summarizeTrialChanges & apiSourceLabel', () => {
  it('formats API inheritance modes honestly', () => {
    expect(apiSourceLabel(undefined)).toContain('不托管')
    expect(apiSourceLabel({ inheritance: 'none', providerIds: [] })).toContain('不托管')
    expect(
      apiSourceLabel({
        inheritance: 'default',
        providerIds: [],
        defaultModel: { providerName: 'deepseek', model: 'deepseek-chat' },
      }),
    ).toBe('继承全局默认（deepseek/deepseek-chat）')
    expect(apiSourceLabel({ inheritance: 'custom', providerIds: ['p1', 'p2'] })).toBe('自选供应商（2 个）')
  })

  it('summarizes DSH version, Runtime, API source, scope and workspace', () => {
    const versions = [makeVersion('0.1.5', true), makeVersion('0.1.7', true)]
    const runtimes: Runtime[] = [
      { id: 'node-22', name: 'Node 22', major: 22, version: '22.11.0', lts: true, size: 0, state: { kind: 'installed', installedAt: '2026-09-01' } },
      { id: 'node-24', name: 'Node 24', major: 24, version: '24.0.0', lts: true, size: 0, state: { kind: 'installed', installedAt: '2026-09-01' } },
    ]
    const source = makeInstance({
      id: 'daily',
      name: '日常',
      versionId: 'dsh-0.1.5',
      runtimeId: 'node-22',
      api: { inheritance: 'default', providerIds: [] },
    })

    const summary = summarizeTrialChanges({
      source,
      targetVersion: '0.1.7',
      targetRuntimeId: 'node-24',
      scope: 'config+sessions',
      workspace: 'fresh',
      versions,
      runtimes,
    })

    expect(summary.dshFrom).toBe('0.1.5')
    expect(summary.dshTo).toBe('0.1.7')
    expect(summary.dshChanged).toBe(true)
    expect(summary.runtimeFrom).toBe('Node 22 (v22.11.0)')
    expect(summary.runtimeTo).toBe('Node 24 (v24.0.0)')
    expect(summary.runtimeChanged).toBe(true)
    expect(summary.apiSource).toBe('继承全局默认供应商')
    expect(summary.scopeLabel).toBe('环境配置＋会话')
    expect(summary.workspaceLabel).toBe('新建副本专用空目录')
  })
})
