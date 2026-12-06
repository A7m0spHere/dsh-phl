import { useState } from 'react'
import { Button, Notice } from '@/components/ui'
import { parseThrownError } from '@/lib/errorCodes'
import { useUIStore } from '@/stores'
import { refreshPluginMatrixRecovery } from '@/stores/instanceMatrixRecovery'

export function PluginMatrixRecoveryNotice({ reason }: { reason: string }) {
  const [busy, setBusy] = useState(false)
  const retry = async () => {
    setBusy(true)
    try {
      await refreshPluginMatrixRecovery()
    } catch (error) {
      useUIStore.getState().toast({ kind: 'error', title: '恢复检查失败', message: parseThrownError(error).message })
    } finally {
      setBusy(false)
    }
  }

  return <Notice tone="warn" title="插件批量操作待恢复" className="mb-4"
    action={<Button size="sm" disabled={busy} onClick={() => void retry()}>{busy ? '正在检查…' : '重试恢复'}</Button>}>
    <p className="break-words">{reason}</p>
    <p>请确认相关实例已停止。配置冲突处理后，可以重试恢复并启动实例。</p>
  </Notice>
}
