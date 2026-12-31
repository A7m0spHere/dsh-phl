import { tr } from '@/i18n'
import { useEffect, useState } from 'react'
import { SettingRow, Switch } from '@/components/ui'
import { desktop, loginStartupEnabled, setLoginStartup } from '@/lib/desktop'
import { parseThrownError } from '@/lib/errorCodes'
import { useUIStore } from '@/stores'

export function LoginStartupRow() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  useEffect(() => {
    if (!desktop.isDesktop) return
    let active = true
    void loginStartupEnabled().then((value) => {
      if (active) setEnabled(value)
    }, () => { if (active) setError(true) })
    return () => { active = false }
  }, [])

  const change = async (value: boolean) => {
    setBusy(true)
    try {
      const actual = await setLoginStartup(value)
      setEnabled(actual)
      if (actual !== value) throw new Error(tr('系统报告的自启状态与设置不一致。'))
    } catch (err) {
      useUIStore.getState().toast({ kind: 'error', title: tr('更新自启设置失败'), message: parseThrownError(err).message })
      setEnabled(await loginStartupEnabled().catch(() => null))
    } finally { setBusy(false) }
  }

  return <SettingRow title={tr('登录系统时启动 PHL')}
    description={error ? tr('暂时无法读取系统自启状态。') : tr('登录当前系统账户时打开 PHL。')}
    control={<Switch label={tr('登录系统时启动 PHL')} disabled={enabled === null || busy}
      checked={enabled === true} onChange={(value) => void change(value)} />}
  />
}
