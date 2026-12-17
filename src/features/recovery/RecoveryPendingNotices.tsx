import { useState, type ReactNode } from 'react'
import { Button, Notice } from '@/components/ui'
import { parseThrownError } from '@/lib/errorCodes'
import { useUIStore } from '@/stores'
import { retryInstanceRecovery } from '@/stores/instanceRecovery'
import type { Instance } from '@/types'

export function RecoveryPendingNotices({ instance }: {
  instance: Pick<Instance, 'id' | 'snapshotRecovery' | 'pluginMatrixRecovery'>
}) {
  const [busy, setBusy] = useState(false)
  const retry = async () => {
    setBusy(true)
    const toast = useUIStore.getState().toast
    try {
      const outcome = await retryInstanceRecovery(instance.id)
      if (outcome === 'recovered') toast({ kind: 'success', title: '实例恢复已完成' })
      if (outcome === 'pending') toast({ kind: 'warn', title: '实例仍待恢复', message: '请查看详情中的原因。' })
    } catch (error) {
      toast({ kind: 'error', title: '恢复失败', message: parseThrownError(error).message })
    } finally {
      setBusy(false)
    }
  }
  const action = <Button size="sm" disabled={busy} onClick={() => void retry()}>
    {busy ? '正在恢复…' : '重试恢复'}
  </Button>

  return <>
    {instance.snapshotRecovery && <PendingNotice title="快照还原待恢复" reason={instance.snapshotRecovery} action={action} />}
    {instance.pluginMatrixRecovery && <PendingNotice title="插件批量操作待恢复" reason={instance.pluginMatrixRecovery} action={action} />}
  </>
}

function PendingNotice({ title, reason, action }: { title: string; reason: string; action: ReactNode }) {
  return <Notice tone="warn" title={title} className="mb-4" action={action}>
    <p className="break-words">{reason}</p>
    <p>{title === '插件批量操作待恢复'
      ? '需停止同一批次的相关实例；恢复会一并处理这些实例的配置。'
      : '请确认实例已停止。冲突处理后，可以重试恢复。'}</p>
  </Notice>
}
