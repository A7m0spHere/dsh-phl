import { describe, expect, it } from 'vitest'
import { draftIssues, pickDefaultRuntime, pickDefaultVersion, pickSetupVersion } from './wizardDefaults'
import type { DshVersion, InstanceDraft, Runtime } from '@/types'

const v = (name: string, patch: Partial<DshVersion> = {}): DshVersion =>
  ({
    id: `dsh-${name}`,
    name,
    releasedAt: '2026-09-17T00:00:00.000Z',
    state: { kind: 'available' },
    ...patch,
  }) as DshVersion

/** Newest first — the order `list_dsh_versions` returns. */
const catalog = [
  v('0.1.6-alpha.2', { pendingPublish: true }),
  v('0.1.6-alpha.1'),
  v('0.1.5-rc.2'),
]

describe('pickDefaultVersion', () => {
  it('skips a GitHub-only row instead of opening the wizard on a blocked choice', () => {
    expect(pickDefaultVersion(catalog)?.name).toBe('0.1.6-alpha.1')
  })

  it('prefers an installed version over a newer uninstalled one', () => {
    const versions = [...catalog, v('0.1.5-rc.1', { state: { kind: 'installed', installedAt: 'x' } })]
    expect(pickDefaultVersion(versions)?.name).toBe('0.1.5-rc.1')
  })

  it('does not let a legacy maintenance-line version take the installed seat', () => {
    const versions = [
      v('0.1.0-rc.7', { legacy: true, state: { kind: 'installed', installedAt: 'x' } }),
      v('0.1.5-rc.2', { state: { kind: 'installed', installedAt: 'y' } }),
    ]
    expect(pickDefaultVersion(versions)?.name).toBe('0.1.5-rc.2')
    // With nothing else on offer it is still a better default than none.
    expect(pickDefaultVersion([versions[0]])?.name).toBe('0.1.0-rc.7')
  })

  it('honours the clone source even when that version is GitHub-only', () => {
    expect(pickDefaultVersion(catalog, 'dsh-0.1.6-alpha.2')?.name).toBe('0.1.6-alpha.2')
    expect(pickDefaultVersion(catalog, null)?.name).toBe('0.1.6-alpha.1')
  })

  it('reports nothing when only GitHub-only releases exist', () => {
    expect(pickDefaultVersion([v('0.2.0-alpha.1', { pendingPublish: true })])).toBeUndefined()
    expect(pickDefaultVersion([])).toBeUndefined()
  })
})

const runtime = (major: number, patch: Partial<Runtime> = {}): Runtime => ({
  id: `node-${major}.1.0`, name: `Node ${major}`, version: `${major}.1.0`,
  major, lts: true, size: 1, state: { kind: 'available' }, ...patch,
})

describe('first-run recommendations', () => {
  const release = (name: string, patch: Partial<DshVersion> = {}) => v(name, {
    requiresNode: [22, 24], channel: 'stable', ...patch,
  })

  it('chooses a compatible downloadable Node on an empty machine', () => {
    expect(pickDefaultRuntime([runtime(26), runtime(24), runtime(22)], release('1'))?.major).toBe(24)
  })

  it('reuses an installed compatible Node, including a detected system Node', () => {
    const system = runtime(22, { id: 'node-system', system: true, state: { kind: 'installed', installedAt: '' } })
    expect(pickDefaultRuntime([runtime(24), system], release('1'))).toBe(system)
  })

  it('keeps unknown Node requirements usable and skips legacy or busy runtimes', () => {
    expect(pickDefaultRuntime([
      runtime(24, { legacy: true }), runtime(22, { state: { kind: 'removing' } }), runtime(26),
    ], release('1', { requiresNode: [] }))?.major).toBe(26)
  })

  it('selects a stable release with a matching runtime ahead of a newer preview', () => {
    const stable = release('1')
    expect(pickSetupVersion([
      release('3', { pendingPublish: true }), release('2', { channel: 'alpha' }), stable,
    ], [runtime(24)])).toBe(stable)
  })

  it('excludes releases that have no matching runtime and reuses installed releases', () => {
    const installed = release('1', { state: { kind: 'installed', installedAt: '' } })
    expect(pickSetupVersion([
      release('3', { requiresNode: [30] }), release('2'), installed,
    ], [runtime(24)])).toBe(installed)
    expect(pickSetupVersion([release('3', { requiresNode: [30] })], [runtime(24)])).toBeUndefined()
  })
})

describe('DSH 0.3 runtime selection', () => {
  const rc = v('0.3.0-rc.2', { requiresNode: [24, 26], nodeRange: '^24.22.3 || >=26.13.1' })
  it.each([
    ['24.22.2', false], ['24.22.3', true], ['25.9.0', false],
    ['26.13.0', false], ['26.13.1', true], ['27.0.0', true], ['26.14.0-rc.1', false],
  ] as const)('checks the full installed version %s', (version, accepted) => {
    const node = runtime(Number(version.split('.')[0]), { version })
    expect(!!pickDefaultRuntime([node], rc)).toBe(accepted)
  })

  it('does not prefer a stale system patch over a compatible download', () => {
    const old = runtime(24, { id: 'node-system', version: '24.22.2', state: { kind: 'installed', installedAt: '' } })
    const next = runtime(24, { version: '24.22.3' })
    expect(pickDefaultRuntime([old, next], rc, old.id)).toBe(next)
  })
})

const draft = (patch: Partial<InstanceDraft> = {}): InstanceDraft => ({
  name: 'Dev',
  note: '',
  kind: 'development',
  hue: 0,
  versionId: 'dsh-0.1.6-alpha.1',
  runtimeId: 'node-22',
  autoPort: true,
  port: 3080,
  apiInheritance: 'default',
  ...patch,
})

const version = (patch: Partial<DshVersion> = {}): DshVersion =>
  ({ id: 'dsh-0.1.6-alpha.1', name: '0.1.6-alpha.1', state: { kind: 'available' }, ...patch }) as DshVersion

describe('draftIssues', () => {
  it('passes a fully chosen, installable draft', () => {
    expect(draftIssues(draft(), [], version())).toEqual({})
  })

  it('blocks a GitHub-only version instead of promising a download', () => {
    // The row is in the ordinary resting state; only `pendingPublish` says npm
    // has nothing to fetch. Creating from it produced an instance that could
    // not start (2026-09-10 review #17).
    const issues = draftIssues(draft(), [], version({ pendingPublish: true }))
    expect(issues.version).toContain('仅在 GitHub 发布')
    expect(issues.version).toContain('0.1.6-alpha.1')
  })

  it('still reports an unchosen version when the catalog row is missing', () => {
    expect(draftIssues(draft({ versionId: null }), [], undefined).version).toBe('请选择一个 DSH 版本')
    expect(draftIssues(draft({ versionId: null }), [], version()).version).toBe('请选择一个 DSH 版本')
  })

  it('keeps the name / runtime / port rules in one place', () => {
    const issues = draftIssues(
      draft({ name: '  ', runtimeId: null, autoPort: false, port: 80 }),
      ['Taken'],
      version(),
    )
    expect(issues.name).toBe('请填写实例名称')
    expect(issues.runtime).toBe('请选择一个 Node Runtime')
    expect(issues.port).toBe('端口需要是 1024 – 65535 之间的整数')
    expect(draftIssues(draft({ name: 'Taken' }), ['Taken'], version()).name).toBe('已存在同名实例')
  })
})
