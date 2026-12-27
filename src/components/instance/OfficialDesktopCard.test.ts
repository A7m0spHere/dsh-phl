import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { OfficialDesktopInfo } from '@/types'
import { OfficialDesktopCard } from './OfficialDesktopCard'

const probe = vi.hoisted(() => ({ info: null as OfficialDesktopInfo | null, error: null as string | null }))
vi.mock('@/stores/officialDesktopStore', () => ({
  useOfficialDesktopStore: (selector: (state: typeof probe) => unknown) => selector(probe),
}))

function render(info: OfficialDesktopInfo | null, error: string | null = null) {
  Object.assign(probe, { info, error })
  return renderToStaticMarkup(createElement(OfficialDesktopCard))
}

describe('official desktop card', () => {
  it('hides the card until an install is detected, including in the browser', () => {
    expect(render(null)).toBe('')
    expect(render({ status: 'unsupported' })).toBe('')
    expect(render({ status: 'not_installed' })).toBe('')
    expect(render({ status: 'unknown' })).toBe('')
  })

  it('starts collapsed and offers only the appropriate read-only controls', () => {
    const installed = { status: 'installed', root: '/apps' } as const
    const stopped = render({ ...installed, running: false })
    expect(stopped).toContain('<details')
    expect(stopped).not.toMatch(/<details[^>]* open/)
    expect(stopped).toContain('PHL 只读管理')
    expect(stopped).toContain('打开安装目录')
    expect(stopped).toContain('重新检测')
    expect(stopped).toContain('未运行')
    expect(stopped).toContain('启动')
    expect(stopped).not.toContain('请求退出')
    const running = render({ ...installed, running: true })
    expect(running).toContain('运行中')
    expect(running).toContain('请求退出')
    expect(running).not.toContain('启动')
  })

  it('offers a recheck without inviting a second launch on an untrusted probe', () => {
    for (const card of [
      render({ status: 'installed' }),
      render({ status: 'installed', running: false }, '无法确认'),
    ]) {
      expect(card).toContain('状态未知')
      expect(card).toContain('重新检测')
      expect(card).not.toContain('未运行')
      expect(card).not.toContain('启动')
      expect(card).not.toContain('请求退出')
    }
  })
})
