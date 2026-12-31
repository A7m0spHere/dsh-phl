import { tr } from '@/i18n'
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import {
  CloudDownload,
  KeyRound,
  Plus,
  RefreshCw,
  WandSparkles,
} from 'lucide-react'
import { cn } from '@/lib/cn'
import { parseThrownError } from '@/lib/errorCodes'
import { isDesktop as isDesktopFlag } from '@/lib/desktopCore'
import { repository } from '@/services'
import { useMotion } from '@/lib/motion'
import {
  useApiConfigStore,
  useInstanceStore,
  useUIStore,
} from '@/stores'
import type { ApiProvider } from '@/types'
import {
  Button,
  EmptyState,
  SectionCard,
  Select,
  SettingRow,
  Skeleton,
  Tooltip,
} from '@/components/ui'
import { PageShell } from '@/components/layout/Page'
import { PanelDivider, PanelGroup, PanelItem, PanelShell, PanelStat } from '@/components/layout/Panel'

import { NewProviderCard } from '@/features/api-config/fields'
import { DefaultModelPicker } from '@/features/api-config/DefaultModelPicker'
import { ProviderCard } from '@/features/api-config/ProviderCard'
import { InstanceBindingRow } from '@/features/api-config/InstanceBindingRow'

export function ApiConfigPanel() {
  const config = useApiConfigStore((s) => s.config)
  const instances = useInstanceStore((s) => s.instances)
  const snapshots = useApiConfigStore((s) => s.snapshots)
  const navigate = useUIStore((s) => s.navigate)

  const managed = instances.filter((i) => i.api && i.api.inheritance !== 'none')
  // Local edits are no longer errors to fix at launch; they are information.
  const dirty = managed.filter((i) => snapshots[i.id]?.localChanges).length

  return (
    <PanelShell>
      <PanelGroup title={tr('配置库')}>
        <PanelStat label={tr('供应商')} value={tr('{0} 个', config?.providers.length ?? 0)} />
        <PanelStat label={tr('托管实例')} value={`${managed.length} / ${instances.length}`} />
        <PanelStat label={tr('有本地改动')} value={dirty ? tr('{0} 个', dirty) : tr('无')} />
      </PanelGroup>

      {(config?.providers.length ?? 0) > 0 && (
        <>
          <PanelDivider />
          <PanelGroup title={tr('供应商')}>
            {config!.providers.map((p) => (
              <PanelItem
                key={p.id}
                groupId="api-providers"
                icon={<KeyRound size={14} />}
                label={p.name}
                count={p.models.length || undefined}
                active={false}
                onClick={() => navigate({ name: 'apiConfig' })}
              />
            ))}
          </PanelGroup>
        </>
      )}

      <div className="mt-auto p-3">
        <div className="flex items-start gap-2 rounded-lg bg-surface-sunken p-3 text-sm leading-relaxed text-ink-faint ring-1 ring-inset ring-line">
          <KeyRound size={13} className="mt-[2px] shrink-0" />
          <span>{tr('密钥可填入 PHL（保存在本机配置目录，启动实例时注入，不写入实例目录），也可只填环境变量名、由系统环境或 DSH 凭据提供。')}</span>
        </div>
      </div>
    </PanelShell>
  )
}

/* ------------------------------------------------------------------ *
 * instance bindings row
 * ------------------------------------------------------------------ */

export function ApiConfigPage() {
  const config = useApiConfigStore((s) => s.config)
  const loaded = useApiConfigStore((s) => s.loaded)
  const saving = useApiConfigStore((s) => s.saving)
  const enriching = useApiConfigStore((s) => s.enriching)
  const enrichMissingModels = useApiConfigStore((s) => s.enrichMissingModels)
  const updateProvider = useApiConfigStore((s) => s.updateProvider)
  const removeProvider = useApiConfigStore((s) => s.removeProvider)
  const clearCredential = useApiConfigStore((s) => s.clearCredential)
  const setDefaults = useApiConfigStore((s) => s.setDefaults)
  const importFromInstance = useApiConfigStore((s) => s.importFromInstance)
  const refreshSnapshots = useApiConfigStore((s) => s.refreshSnapshots)
  const syncInstance = useApiConfigStore((s) => s.syncInstance)
  const syncing = useApiConfigStore((s) => s.syncing)
  // Subscribed (not getState) so the batch-sync counts re-render as
  // snapshots land — a count frozen at page-load would be a lie by the
  // first 采纳/同步.
  const snapshots = useApiConfigStore((s) => s.snapshots)
  const instances = useInstanceStore((s) => s.instances)
  const instanceStates = useInstanceStore((s) => s.states)
  const confirm = useUIStore((s) => s.confirm)
  const toast = useUIStore((s) => s.toast)
  const { stagger, riseItem } = useMotion()

  const [adding, setAdding] = useState(false)
  const [importTarget, setImportTarget] = useState('')

  // Opening the API page lazily refreshes the model catalog (TTL-gated, an
  // empty batch writes nothing): the week-old cache used to be why a model
  // released yesterday "couldn't be completed" until a second enrich ran.
  useEffect(() => {
    if (!isDesktopFlag) return
    void repository.enrichModelMetadata({ models: [] }).catch(() => undefined)
  }, [])

  // Live badges are library-relative too: a provider rename is invisible to
  // `bindingsKey`, so the effect also rides the library identity — every
  // save (adoption and provider edits included) re-snapshots the list.
  const bindingsKey = useMemo(
    () => instances.map((i) => `${i.id}:${i.api?.inheritance}:${i.api?.syncedHash ?? ''}`).join('|'),
    [instances],
  )
  useEffect(() => {
    if (!loaded || !config || instances.length === 0) return
    void refreshSnapshots(Object.fromEntries(instances.map((i) => [i.id, i.api ?? { inheritance: 'none', providerIds: [] }])))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, !!config, bindingsKey, config])

  /**
   * Batch sync pushes only the *clean* managed instances (no local edits, not
   * running). Instances whose files carry user edits are deliberately left to
   * the per-row 覆盖同步 — "一键覆盖所有实例" that silently eats 11 instances'
   * tinkering is the failure mode we removed launch-time rewriting for.
   */
  const cleanTargets = instances.filter((i) => {
    const b = i.api
    if (!b || b.inheritance === 'none') return false
    if (instanceStates[i.id]?.status === 'running') return false
    const snapshot = snapshots[i.id]
    return !isDesktopFlag || (!!snapshot?.revision && !snapshot.conflict && !snapshot.localChanges)
  })

  const onBulkSync = async () => {
    if (cleanTargets.length === 0) return
    // Only instances the push actually skips are worth reporting: running
    // ones are un-syncable by policy and not part of the 覆盖 story.
    const dirtyCount = instances.filter((i) => {
      const b = i.api
      if (!b || b.inheritance === 'none') return false
      if (instanceStates[i.id]?.status === 'running') return false
      return snapshots[i.id]?.localChanges
    }).length
    const ok = await confirm({
      title: tr('同步 {0} 个实例', cleanTargets.length),
      message:
        dirtyCount > 0
          ? tr('将把全局库写入 {0} 个无本地改动的实例；另有 {1} 个存在本地改动，已跳过——请在它们各自的选择里逐条覆盖。', cleanTargets.length, dirtyCount)
          : tr('将把全局库写入以下所有托管且无本地改动的实例。'),
      detail: cleanTargets.map((i) => i.name).join(tr('、')),
      confirmLabel: tr('同步'),
    })
    if (!ok) return
    // syncInstance surfaces its own per-instance error toast and returns
    // null; count the successes so the summary does not over-report.
    let done = 0
    for (const i of cleanTargets) {
      const applied = await syncInstance(i.id, i.api!)
      if (!applied) continue
      done += 1
      await useApiConfigStore.getState().refreshSnapshots({ [i.id]: applied })
    }
    toast(
      done === cleanTargets.length
        ? { kind: 'success', title: tr('已同步 {0} 个实例', done) }
        : {
            kind: 'warn',
            title: tr('同步完成 {0} 个，失败 {1} 个', done, cleanTargets.length - done),
            message: tr('失败的具体原因见各自弹出的提示。'),
          },
    )
  }

  const usedByCount = (providerId: string) =>
    instances.filter((i) => {
      const b = i.api
      if (!b || b.inheritance === 'none') return false
      if (b.inheritance === 'default')
        return !!config?.providers.find((p) => p.id === providerId && p.enabled)
      return b.providerIds.includes(providerId)
    }).length

  const onEditProvider = async (id: string, patch: Partial<ApiProvider>) => {
    const old = config?.providers.find((p) => p.id === id)
    // Renaming the env-var reference orphans the key DSH already stored under
    // the old name — make that choice explicit rather than silent.
    if (old && patch.apiKeyEnv && patch.apiKeyEnv !== old.apiKeyEnv && usedByCount(id) > 0) {
      const ok = await confirm({
        title: tr('更换密钥环境变量'),
        message: tr('{0} 个已绑定实例此前按 {1} 解析密钥。改名后需要在 DSH 中为新变量重新配置一次密钥，除非系统环境里已有同名变量。', usedByCount(id), old.apiKeyEnv),
        detail: `${old.apiKeyEnv} → ${patch.apiKeyEnv}`,
        confirmLabel: tr('仍然更换'),
      })
      if (!ok) return
    }
    // A rename leaves the old-named entry inside instance files (they carry
    // no old-name marker) — where it resurfaces as "本地新增" and invites a
    // mistaken 采纳. Same discipline as the env-var rename: warn first.
    if (
      old &&
      patch.name &&
      patch.name !== old.name &&
      instances.some((i) => i.api && i.api.inheritance !== 'none' && i.api.syncedHash)
    ) {
      const ok = await confirm({
        title: tr('重命名供应商标识'),
        message: tr('已下发到实例的条目仍用旧名保留——下次同步会把新名写入，而旧名条目会被识别为"本地新增"。如只是想改显示信息，请改备注而不是标识。'),
        detail: `${old.name} → ${patch.name}`,
        confirmLabel: tr('仍然重命名'),
      })
      if (!ok) return
    }
    if (patch.name && config?.providers.some((p) => p.id !== id && p.name === patch.name)) {
      toast({ kind: 'error', title: tr('供应商标识重复'), message: tr('供应商标识 {0} 已被占用。', patch.name) })
      return
    }
    await updateProvider(id, patch)
  }

  const onDeleteProvider = async (id: string) => {
    const used = usedByCount(id)
    const ok = await confirm({
      title: tr('删除供应商'),
      message: used
        ? tr('{0} 个实例绑定了这个供应商。下发采用增量合并：它已写入实例的部分会保留在实例配置里（PHL 不再更新它），如需彻底删除请在该实例的 DSH 中操作。', used)
        : tr('将从全局库中移除；已下发到实例的副本保留不变。'),
      tone: 'danger',
      confirmLabel: tr('删除'),
    })
    if (ok) await removeProvider(id)
  }

  const onClearCredential = async (id: string, name: string) => {
    const ok = await confirm({
      title: tr('清除已存密钥'),
      message: tr('将从系统凭据管理器删除「{0}」的密钥。绑定它的实例下次启动将失去注入，可随时在编辑中重新填入。', name),
      tone: 'danger',
      confirmLabel: tr('清除'),
    })
    if (!ok) return
    try {
      await clearCredential(id)
      toast({ kind: 'success', title: tr('已清除密钥'), message: tr('系统凭据管理器中的条目已删除。') })
    } catch (e) {
      toast({ kind: 'error', title: tr('清除密钥失败'), message: parseThrownError(e).message })
    }
  }

  const onImport = async () => {
    if (!importTarget) return
    const seeded = await importFromInstance(importTarget)
    if (seeded) {
      setImportTarget('')
      toast({
        kind: 'success',
        title: tr('已从实例导入'),
        message: tr('{0} 个供应商已进入全局库，可继续编辑名称与密钥变量。', seeded.providers.length),
      })
    }
  }

  if (!loaded) {
    return (
      <PageShell title={tr('模型与 API')} subtitle={tr('维护一份全局供应商配置，按实例下发到 DSH。')}>
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-[92px]" />
          ))}
        </div>
      </PageShell>
    )
  }

  const providerCount = config?.providers.length ?? 0
  const isEmpty = providerCount === 0 && !adding

  return (
    <PageShell
      title={tr('模型与 API')}
      subtitle={tr('在这里配置一次，新建实例开箱即用；存量实例可随时同步或接管。密钥可直接填入（存本机、启动时注入），也可引用已有环境变量。')}
      actions={
        providerCount > 0 && !adding ? (
          <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" disabled={saving || enriching} onClick={() => void enrichMissingModels()}>
            <WandSparkles size={12} />{enriching ? tr('补全中…') : tr('补全缺失模型信息')}
          </Button>
          {/* Explicitly re-download the catalogs first — the escape hatch when
              a model shipped hours ago and the daily cache hasn't rolled. */}
          <Tooltip content={tr('重新下载模型目录后再补全（较慢）')}>
            <Button size="sm" variant="ghost" disabled={saving || enriching} onClick={() => void enrichMissingModels(true)}>
              <RefreshCw size={12} />
            </Button>
          </Tooltip>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => setAdding(true)}>
            <Plus size={12} />
            {tr('新增供应商')}
          </Button>
          </div>
        ) : undefined
      }
    >
      <motion.div variants={stagger()} initial="hidden" animate="show" className="space-y-4">
        {isEmpty ? (
          <motion.div variants={riseItem}>
            <EmptyState
              icon={<KeyRound size={20} />}
              title={tr('还没有全局配置库')}
              description={tr('新建一个供应商，或读取已有实例的模型配置并导入。')}
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button variant="primary" onClick={() => setAdding(true)}>
                    <Plus size={13} />
                    {tr('新建供应商')}
                  </Button>
                  {instances.length > 0 && (
                    <>
                      <Select
                        value={importTarget}
                        onChange={(e) => setImportTarget(e.target.value)}
                        className="w-[180px]"
                      >
                        <option value="">{tr('从实例导入…')}</option>
                        {instances.map((i) => (
                          <option key={i.id} value={i.id}>
                            {i.name}
                          </option>
                        ))}
                      </Select>
                      <Button variant="secondary" disabled={!importTarget} onClick={() => void onImport()}>
                        <CloudDownload size={13} />
                        {tr('导入')}
                      </Button>
                    </>
                  )}
                </div>
              }
            />
          </motion.div>
        ) : (
          <div className="space-y-2">
            <AnimatePresence initial={false}>
              {adding && (
                <NewProviderCard key="new" onCancel={() => setAdding(false)} />
              )}
            </AnimatePresence>

            {providerCount > 0 && (
              <motion.ul variants={stagger()} initial="hidden" animate="show" className="space-y-2">
                {(config?.providers ?? []).map((p) => (
                  <ProviderCard
                    key={p.id}
                    provider={p}
                    isDefault={config?.defaultProviderId === p.id}
                    usedBy={usedByCount(p.id)}
                    onDelete={() => void onDeleteProvider(p.id)}
                    onEdit={(patch) => void onEditProvider(p.id, patch)}
                    onClearCredential={isDesktopFlag ? () => void onClearCredential(p.id, p.name) : undefined}
                  />
                ))}
              </motion.ul>
            )}
          </div>
        )}

        {providerCount > 0 && (
          <motion.div variants={riseItem}>
            <SectionCard title={tr('默认模型')} description={tr('下发给所有「继承全局」实例的默认配置')}>
          <SettingRow
            title={tr('默认供应商')}
            control={
              <Select
                value={config?.defaultProviderId ?? ''}
                onChange={(e) => void setDefaults(e.target.value || undefined, config?.defaultModel)}
                className="w-[220px]"
              >
                <option value="">{tr('未选择')}</option>
                {(config?.providers ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            }
          />
          <SettingRow
            title={tr('默认模型')}
            description={tr('按 供应商/模型 记录；实例详情页可单独覆盖')}
            control={
              <DefaultModelPicker
                providers={config?.providers ?? []}
                value={config?.defaultModel}
                onChange={(dm) => void setDefaults(config?.defaultProviderId, dm)}
              />
            }
          />
            </SectionCard>
          </motion.div>
        )}

        {providerCount > 0 && (
          <motion.div variants={riseItem}>
            <SectionCard
              title={tr('实例绑定')}
              description={tr('展示每个实例当前真实生效的配置。实例内改动会被保留；同步按全局库覆盖（覆盖前有确认），采纳把实例配置合入全局库。')}
              extra={
                cleanTargets.length > 0 ? (
                  <Button size="xs" variant="secondary" disabled={!!syncing} onClick={() => void onBulkSync()}>
                    <RefreshCw size={11} className={cn(syncing && 'animate-spin')} />
                    {tr('批量同步（')}{cleanTargets.length}{tr('）')}
                  </Button>
                ) : undefined
              }
            >
                {instances.length === 0 ? (
                  <div className="px-4 py-3 text-sm text-ink-faint">{tr('还没有实例。')}</div>
                ) : (
                  instances.map((i) => (
                    <InstanceBindingRow key={i.id} instanceId={i.id} name={i.name} />
                  ))
                )}
            </SectionCard>
          </motion.div>
        )}
      </motion.div>
    </PageShell>
  )
}

/* ------------------------------------------------------------------ *
 * default-model picker (provider + model)
 * ------------------------------------------------------------------ */
