import { expect, it } from 'vitest'
import type { PluginHealthReport } from '@/lib/desktopPlugins'
import { makeRecoveryReport } from './diagnosticReport'

it('exports allowlisted diagnostic facts without sharing raw instance or plugin data', () => {
  const privateText = 'secret-fixture C:\\Users\\private\\work https://localhost/?token=private'
  const instance = { versionId: 'dsh-0.2.2-rc.1', runtimeId: 'node-24.21.0', profile: 'web', name: privateText }
  const error = { title: privateText, detail: privateText, hint: privateText, code: 'port-conflict' } as const
  const findings: PluginHealthReport = {
    instanceId: privateText, generatedAt: privateText, managed: true,
    findings: ['profile-config-invalid', privateText].map((kind) => ({
      kind, severity: 'error', plugin: privateText, evidence: privateText,
      impact: privateText, suggestion: privateText, repairable: false, action: null,
    })),
  }
  const report = makeRecoveryReport(instance, {
    kind: 'launch', state: { status: 'error', phase: 'spawn', webUrl: privateText }, error,
  }, findings)

  expect(report).not.toContain('secret-fixture')
  expect(report).not.toContain('token=')
  expect(report).not.toContain('Users')
  expect(JSON.parse(report.slice(report.indexOf('\n') + 1))).toMatchObject({
    dshVersion: '0.2.2-rc.1', nodeRuntime: 'node-24.21.0', profile: 'web', failure: 'launch',
    mode: 'ordinary', lastLaunchPhase: 'spawn', errorCode: 'port-conflict',
    pluginChecks: { 'profile-config-invalid': 1, unknown: 1 },
  })
})

it('reports unrecognised bindings and unrun checks as unknown', () => {
  const report = makeRecoveryReport({ versionId: 'dsh-1.2.3-private', runtimeId: 'node-private', profile: 'private' }, {
    kind: 'exit', exit: { code: -1, at: 1000, ranFor: 0 },
  }, null)
  expect(JSON.parse(report.slice(report.indexOf('\n') + 1))).toMatchObject({
    dshVersion: null, nodeRuntime: null, profile: null, pluginChecks: null, exitCode: -1,
  })
})
