import { tr } from '@/i18n'
import { appVersion } from '@/lib/desktopUpdate'
import type { PluginHealthReport } from '@/lib/desktopPlugins'
import { parsePhlError } from '@/lib/errorCodes'
import { LAUNCH_PHASES, type Instance, type InstanceRuntimeState } from '@/types/instance'
import { PLUGIN_HEALTH_LABELS } from '@/features/plugins/health'

export type RecoveryFailure =
  | { kind: 'launch'; state: InstanceRuntimeState; error: NonNullable<InstanceRuntimeState['error']> }
  | { kind: 'webui'; safeMode: boolean; error: NonNullable<InstanceRuntimeState['lastWebuiError']> }
  | { kind: 'exit'; exit: NonNullable<InstanceRuntimeState['lastExit']> }

const DSH_VERSION = /^dsh-(\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:alpha|beta|rc)\.\d{1,4})?)$/
const NODE_RUNTIME = /^node-(?:system|\d{1,4}(?:\.\d{1,4}\.\d{1,4})?)$/

/** Build a shareable report from an allowlist of facts. Raw failure text and logs stay local. */
export function makeRecoveryReport(
  instance: Pick<Instance, 'versionId' | 'runtimeId' | 'profile'>,
  failure: RecoveryFailure,
  health: PluginHealthReport | null,
): string {
  const launch = failure.kind === 'launch' ? failure.state : null
  const code = failure.kind === 'launch' ? failure.error.code : undefined
  const exitCode = failure.kind === 'exit' ? failure.exit.code : null
  let pluginChecks: Record<string, number> | null = null
  if (health) {
    pluginChecks = {}
    for (const finding of health.findings) {
      const kind = Object.hasOwn(PLUGIN_HEALTH_LABELS, finding.kind) ? finding.kind : 'unknown'
      pluginChecks[kind] = (pluginChecks[kind] ?? 0) + 1
    }
  }
  const safeMode = failure.kind === 'webui' ? failure.safeMode : launch?.safeMode

  return tr('PHL 启动诊断（脱敏）\n{0}', JSON.stringify({
    schemaVersion: 1,
    phlVersion: appVersion() || null,
    dshVersion: DSH_VERSION.exec(instance.versionId)?.[1] ?? null,
    nodeRuntime: NODE_RUNTIME.test(instance.runtimeId) ? instance.runtimeId : null,
    profile: instance.profile === 'web' ? 'web' : null,
    failure: failure.kind,
    mode: failure.kind === 'exit' ? null : safeMode === true ? 'safe' : 'ordinary',
    lastLaunchPhase: launch?.phase && LAUNCH_PHASES.includes(launch.phase) ? launch.phase : null,
    errorCode: code ? parsePhlError(`[${code}] `).code : null,
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    pluginChecks,
  }, null, 2))
}
