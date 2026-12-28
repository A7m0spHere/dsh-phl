import { describe, expect, it } from 'vitest'
import { resolveUpdate, stableUpdateState } from './updateState'

describe('resolveUpdate (§M4 / §R5 interpretation contract)', () => {
  it('resolved newer → updatable with that version shown', () => {
    expect(
      resolveUpdate({ check: { status: 'resolved', latest: '2.0.0' }, installedVersion: '1.0.0', linked: false }),
    ).toEqual({ newest: '2.0.0', outdated: true })
  })
  it('resolved equal → not updatable', () => {
    expect(
      resolveUpdate({ check: { status: 'resolved', latest: '1.0.0' }, installedVersion: '1.0.0', linked: false }),
    ).toEqual({ newest: '1.0.0', outdated: false })
  })
  it('never-checked → catalog seed is an estimate', () => {
    expect(
      resolveUpdate({ check: undefined, seedLatest: '3.1.0', installedVersion: '3.0.0', linked: false }),
    ).toEqual({ newest: '3.1.0', outdated: true })
    expect(
      resolveUpdate({ check: undefined, seedLatest: undefined, installedVersion: '3.0.0', linked: false }),
    ).toEqual({ newest: undefined, outdated: false })
  })
  it('checking / error / unresolvable are NEVER asserted up to date (§R5)', () => {
    for (const check of [
      { status: 'checking' } as const,
      { status: 'error', message: 'x' } as const,
      { status: 'unresolvable' } as const,
    ]) {
      // Even with a seed that WOULD look newer, a non-resolved state shows no
      // newest and never claims outdated.
      expect(
        resolveUpdate({ check, seedLatest: '9.9.9', installedVersion: '1.0.0', linked: false }),
      ).toEqual({ newest: undefined, outdated: false })
    }
  })
  it('linked plugins are never updatable, but still surface a resolved newest', () => {
    expect(
      resolveUpdate({ check: { status: 'resolved', latest: '2.0.0' }, installedVersion: '1.0.0', linked: true }),
    ).toEqual({ newest: '2.0.0', outdated: false })
  })
})

it('offers batch upgrades only when the stable version has higher precedence', () => {
  expect(stableUpdateState('1.2.0-beta.1', 'v1.2.0')).toBe('available')
  expect(stableUpdateState('1.2.0+local', '1.2.0')).toBe('current')
  expect(stableUpdateState('2.0.0-beta.1', '1.2.0')).toBe('ahead')
  expect(stableUpdateState('bc012ab', '1.2.0')).toBe('unknown')
})

it.each(['2.0.0-rc.1', '2.0.0-beta', '2.01.0', 'HEAD'])('不把 %s 当作可直接更新的稳定版', (latest) => {
  expect(stableUpdateState('1.0.0', latest)).toBe('unknown')
  expect(resolveUpdate({
    check: { status: 'resolved', latest }, installedVersion: '1.0.0', linked: false,
  }).outdated).toBe(false)
})

it('PHL 复核 · 安装版本高于候选版本时，列表与矩阵都不提示升级', () => {
  expect(stableUpdateState('2.0.0', '1.2.0')).toBe('ahead')
  expect(resolveUpdate({
    check: { status: 'resolved', latest: '1.2.0' },
    installedVersion: '2.0.0', linked: false,
  }).outdated).toBe(false)
})

it.each(['1.2.0+local', '2.0.0', 'HEAD', 'bc012ab'])('不把 %s 的差异当作可更新', (installedVersion) => {
  const params = { installedVersion, linked: false }
  expect(resolveUpdate({ ...params, seedLatest: '1.2.0' }).outdated).toBe(false)
  expect(resolveUpdate({ ...params, check: { status: 'resolved', latest: '1.2.0' } }).outdated).toBe(false)
})
