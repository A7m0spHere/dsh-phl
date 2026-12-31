import { afterEach, describe, expect, it, vi } from 'vitest'
import { language, setLanguage, tr } from './index'
import { messages } from './en'
import reports from './en/reports.json'
import { reportText } from './reports'
import { formatDuration, formatRelative } from '@/lib/format'
import { kindLabel, phaseText } from '@/features/tasks/taskLabels'
import { parsePhlError } from '@/lib/errorCodes'
import { pluginSummary } from '@/features/plugins/visuals'
import { PLUGIN_CATEGORY_LABELS } from '@/types'

afterEach(() => {
  setLanguage('zh-CN')
  vi.unstubAllGlobals()
})

describe('interface language', () => {
  it('defaults to Chinese, restores English, and ignores unsupported stored values', async () => {
    expect(language()).toBe('zh-CN')
    const storage = new Map<string, string>()
    vi.stubGlobal('window', { localStorage: { setItem: storage.set.bind(storage), getItem: storage.get.bind(storage) } })
    setLanguage('en')
    vi.resetModules()
    expect((await import('./index')).language()).toBe('en')
    storage.set('phl.language', 'unknown')
    vi.resetModules()
    expect((await import('./index')).language()).toBe('zh-CN')
  })

  it('switches even when storage is blocked and updates the document language', async () => {
    vi.stubGlobal('window', { get localStorage() { throw new Error('blocked') } })
    const root = { lang: '' }
    vi.stubGlobal('document', { documentElement: root })
    vi.resetModules()
    const locale = await import('./index')
    expect(root.lang).toBe('zh-CN')
    locale.setLanguage('en')
    expect(root.lang).toBe('en')
    expect(locale.tr('设置')).toBe('Settings')
  })

  it('translates labels, relative time, progress and recovery hints without changing raw errors', () => {
    setLanguage('en')
    expect(PLUGIN_CATEGORY_LABELS.tools).toBe('Tools')
    expect(kindLabel('instance-create')).toBe('Create instance')
    expect(phaseText({ phase: '撤销 versions', cancelRequested: false, state: 'running' })).toBe('Restoring Versions folder')
    expect(formatDuration(3660)).toBe('1h 1m')
    expect(formatRelative(Date.now() - 61_000)).toBe('1 minute ago')
    expect(formatRelative(Date.now() - 121_000)).toBe('2 minutes ago')
    expect(parsePhlError('[busy] 任务 123')).toMatchObject({ code: 'busy', message: '任务 123', hint: expect.stringContaining('task center') })
    setLanguage('zh-CN')
    expect(PLUGIN_CATEGORY_LABELS.tools).toBe('工具')
    expect(kindLabel('instance-create')).toBe('创建实例')
    expect(formatDuration(3660)).toBe('1 小时 1 分')
  })

  it('interpolates names literally, including placeholders and replacement syntax', () => {
    const name = '实例 {1} $& / 设置'
    setLanguage('en')
    expect(tr('已从「{0}」移除 {1}', name, 'demo')).toBe('Removed demo from “' + name + '”')
    setLanguage('zh-CN')
    expect(tr('已从「{0}」移除 {1}', name, 'demo')).toBe('已从「' + name + '」移除 demo')
  })

  it('uses the supplied English summary and preserves third-party text when missing', () => {
    const plugin = { summary: '原文', summaryEn: 'Description' }
    expect(pluginSummary(plugin)).toBe('原文')
    setLanguage('en')
    expect(pluginSummary(plugin)).toBe('Description')
    expect(pluginSummary({ ...plugin, summaryEn: '  ' })).toBe('原文')
  })

  it('recognizes complete desktop report phrases only', () => {
    setLanguage('en')
    expect(reportText('解包整合包')).toBe('Extract pack')
    expect(reportText('Runtime node-24 已安装（v24.2.1）')).toBe('Runtime node-24 installed (v24.2.1)')
    expect(reportText('端口 3080 可用')).toBe('Port 3080 available')
    expect(reportText('/tmp/端口 3080 可用')).toBe('/tmp/端口 3080 可用')
    expect(reportText('unexpected {0}')).toBe('unexpected {0}')
    expect(reportText('__proto__')).toBe('__proto__')
  })

  it('keeps every English translation nonempty and preserves all argument slots', () => {
    const slots = (s: string) => [...s.matchAll(/\{(\d+)\}/g)].map((match) => match[1]).sort()
    for (const catalog of [messages, reports]) {
      for (const [source, translation] of Object.entries(catalog)) {
        expect(translation.trim(), source).not.toBe('')
        expect(translation, source).not.toMatch(/[\u3400-\u9fff]/)
        expect(slots(translation), source).toEqual(slots(source))
        for (const match of translation.matchAll(/\{(\d+):s\}/g)) {
          expect(slots(source), source).toContain(match[1])
        }
      }
    }
  })
})
