import { tr } from '@/i18n'
import { PanelGroup, PanelShell } from '@/components/layout/Panel'
import { useAdoptionStore } from '@/stores/adoptionStore'

/* ------------------------------------------------------------------ *
 * context panel — a live stepper; the main tree and this panel share
 * `step` through the store, so it always reads "where am I in the flow".
 * ------------------------------------------------------------------ */

const STEPS: { key: string; label: string }[] = [
  { key: 'discover', get label() { return tr('发现环境') } },
  { key: 'configure', get label() { return tr('接入方式') } },
  { key: 'preview', get label() { return tr('预览确认') } },
  { key: 'progress', get label() { return tr('执行接入') } },
]

export function AdoptDshPanel() {
  const step = useAdoptionStore((s) => s.step)
  const index = STEPS.findIndex((st) => st.key === step)
  return (
    <PanelShell>
      <PanelGroup title={tr('接入步骤')}>
        <div className="mt-1 flex flex-col gap-0.5">
          {STEPS.map((st, i) => {
            const done = i < index
            const active = i === index
            return (
              <div
                key={st.key}
                className={`flex items-center gap-2.5 rounded-sm px-1.5 py-1.5 text-base ${
                  active ? 'text-ink' : 'text-ink-muted'
                }`}
              >
                <span
                  className={`flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full text-[11px] ring-1 transition-colors ${
                    done
                      ? 'bg-ok/15 text-ok ring-ok/40'
                      : active
                        ? 'bg-accent/10 text-accent ring-accent/40'
                        : 'bg-surface text-ink-faint ring-line-strong'
                  }`}
                >
                  {done ? '✓' : i + 1}
                </span>
                {st.label}
              </div>
            )
          })}
        </div>
      </PanelGroup>
      <div className="p-3 text-sm text-ink-faint">
        {tr('推荐“复制到 PHL”：原 DSH 保持不变，接入只多占磁盘，不会动你的环境。')}
      </div>
    </PanelShell>
  )
}
