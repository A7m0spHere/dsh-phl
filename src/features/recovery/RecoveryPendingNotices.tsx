import { useState } from 'react'
import { Button, Notice } from '@/components/ui'
import { parseThrownError } from '@/lib/errorCodes'
import { useUIStore } from '@/stores'
import { refreshInstanceRecoveries } from '@/stores/instanceRecovery'
import type { Instance } from '@/types'

export function RecoveryPendingNotices({ instance }: { instance: Pick<Instance, 'snapshotRecovery' | 'pluginMatrixRecovery'> }) {
  return <>
    {instance.snapshotRecovery && <PendingNotice title="快照还原待恢复" reason={instance.snapshotRecovery} />}
    {instance.pluginMatrixRecovery && <PendingNotice title="插件批量操作待恢复" reason={instance.pluginMatrixRecovery} />}
  </>
}

function PendingNotice({ title, reason }: { title: string; reason: string }) {
  const [busy, setBusy] = useState(false)
  const retry = async () => {
    setBusy(true)
    try {
      await refreshInstanceRecoveries()
    } catch (error) {
      useUIStore.getState().toast({ kind: 'error', title: '恢复检查失败', message: parseThrownError(error).message })
    } finally {
      setBusy(false)
    }
  }

  return <Notice tone="warn" title={title} className="mb-4"
    action={<Button size="sm" disabled={busy} onClick={() => void retry()}>{busy ? '正在检查…' : '重试恢复'}</Button>}>
    <p className="break-words">{reason}</p>
    <p>请确认相关实例已停止。冲突处理后，可以重试恢复。</p>
  </Notice>
}
