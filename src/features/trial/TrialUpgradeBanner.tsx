import { tr } from '@/i18n'
import { useMemo, useState } from 'react'
import { ArrowRight, FlaskConical, X } from 'lucide-react'
import { Badge, Button } from '@/components/ui'
import { useCatalogStore, useInstanceStore, useUIStore } from '@/stores'
import { useTrialWizardStore } from './trialStore'
import { pickTrialUpgradeCandidate } from './trialNarrative'

/**
 * Compact home banner for #23 (试升级 + 环境对比 + 回滚).
 * Only appears when a managed instance has a newer *installed* DSH version
 * ready on disk — never advertises uninstalled versions or external homes.
 */
export function TrialUpgradeBanner() {
  const instances = useInstanceStore((s) => s.instances)
  const focusId = useInstanceStore((s) => s.focusId)
  const versions = useCatalogStore((s) => s.versions)
  const navigate = useUIStore((s) => s.navigate)
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)

  const candidate = useMemo(
    () => pickTrialUpgradeCandidate(instances, versions, focusId),
    [instances, versions, focusId],
  )

  if (!candidate) return null
  const key = `${candidate.instance.id}:${candidate.currentVersion.id}->${candidate.targetVersion.id}`
  if (dismissedKey === key) return null

  return (
    <div className="mb-2.5 rounded-lg bg-accent-soft/45 px-3 py-2.5 ring-1 ring-inset ring-accent/20">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm bg-accent/15 text-accent-ink">
          <FlaskConical size={13} />
        </span>
        <span className="text-md font-medium text-ink">{tr('升级前先试跑')}</span>
        <Badge tone="accent">
          {candidate.currentVersion.name}
          <ArrowRight size={10} />
          {candidate.targetVersion.name}
        </Badge>
        <span className="text-xs text-ink-muted">
          {tr('复制「')}{candidate.instance.name}{tr('」到隔离副本并对比环境；不满意可直接删除副本，原实例不受影响。')}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <Button
            variant="primary"
            size="sm"
            onClick={() =>
              useTrialWizardStore
                .getState()
                .open(candidate.instance.id, candidate.targetVersion.name)
            }
          >
            <FlaskConical size={12} />
            {tr('试升级到')} {candidate.targetVersion.name}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => navigate({ name: 'versions' })}
          >
            {tr('版本库')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-label={tr('本次隐藏试升级提示')}
            onClick={() => setDismissedKey(key)}
          >
            <X size={12} />
          </Button>
        </div>
      </div>
    </div>
  )
}
