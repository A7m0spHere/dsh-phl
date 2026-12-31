import { tr } from '@/i18n'
import type { InstanceRuntimeState, ProcessSample } from '@/types'

export function processReading(
  state: InstanceRuntimeState,
  sample: ProcessSample | undefined,
  samplingError: string | null,
  now: number,
): { label: string; tone: 'ok' | 'warn' | 'danger' | 'neutral'; detail: string; sample?: ProcessSample } {
  if (state.status === 'starting') return { label: tr('启动中'), tone: 'warn', detail: '' }
  if (state.status === 'stopping') return { label: tr('停止中'), tone: 'warn', detail: '' }
  if (state.status === 'error') return { label: tr('启动失败'), tone: 'danger', detail: [state.error?.detail, state.error?.hint].filter(Boolean).join('\n') }
  if (state.status === 'stopped') return state.lastExit
    ? { label: tr('异常退出'), tone: 'danger', detail: tr('退出码 {0}，运行 {1} 秒。请查看日志。', state.lastExit.code ?? tr('未知'), state.lastExit.ranFor) }
    : { label: tr('已停止'), tone: 'neutral', detail: '' }
  if (samplingError) return { label: tr('采样失败'), tone: 'warn', detail: samplingError }
  if (!sample || sample.pid !== state.pid || now - sample.sampledAtMs > 6000) {
    return { label: tr('等待采样'), tone: 'warn', detail: tr('等待当前进程的真实资源数据。') }
  }
  if (sample.status !== 'running') return {
    label: sample.status === 'exited' ? tr('进程已退出') : tr('身份待确认'),
    tone: 'warn', detail: sample.reason ?? tr('进程资源数据不可用。'),
  }
  return {
    label: state.error?.title ?? (state.lastWebuiError ? tr('WebUI 异常') : tr('运行中')),
    tone: state.error || state.lastWebuiError ? 'warn' : 'ok',
    detail: state.error?.detail ?? state.lastWebuiError?.headline ?? sample.reason ?? '', sample,
  }
}
