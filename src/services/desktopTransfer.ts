import { cancelTransfer } from '@/lib/desktop'
import { parseThrownError } from '@/lib/errorCodes'
import { Cancelled, newTransferId } from './repository'

/** Abort requests cancellation. Only the backend knows whether it committed. */
export async function withDesktopTransfer<T>(
  prefix: string,
  signal: AbortSignal,
  run: (transferId: string) => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw new Cancelled()
  const transferId = newTransferId(prefix)
  const onAbort = () => void cancelTransfer(transferId)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await run(transferId)
  } catch (err) {
    if (parseThrownError(err).message === 'cancelled') throw new Cancelled()
    throw err instanceof Error ? err : new Error(String(err))
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
