import type { CSSProperties } from 'react'
import { motion } from 'motion/react'
import { cn } from '@/lib/cn'
import { useMotion } from '@/lib/motion'

export type ProgressTone = 'accent' | 'ok' | 'warn' | 'danger'

const TONES: Record<ProgressTone, string> = {
  accent: 'bg-accent',
  ok: 'bg-ok',
  warn: 'bg-warn',
  danger: 'bg-danger',
}
interface ProgressBarProps {
  /** 0..1. Ignored when `indeterminate`. */
  value?: number
  indeterminate?: boolean
  tone?: ProgressTone
  /** Track height in px. */
  height?: number
  className?: string
  /** Adds a travelling highlight — use only while work is actually moving. */
  active?: boolean
}

export function ProgressBar({
  value = 0,
  indeterminate = false,
  tone = 'accent',
  height = 4,
  className,
  active = false,
}: ProgressBarProps) {
  const { t } = useMotion()
  const ratio = Math.max(0, Math.min(1, value))
  const pct = ratio * 100

  return (
    <div
      className={cn('relative w-full overflow-hidden rounded-full bg-ink/[0.08]', className)}
      style={{ height }}
      role="progressbar"
      aria-valuenow={indeterminate ? undefined : Math.round(pct)}
    >
      {indeterminate ? (
        <div className={cn('absolute inset-y-0 w-1/3 animate-shimmer rounded-full', TONES[tone])} />
      ) : (
        <motion.div
          className={cn('h-full w-full rounded-full', TONES[tone])}
          style={{ transformOrigin: 'left' }}
          initial={false}
          animate={{ scaleX: ratio }}
          transition={t(0.24)}
        />
      )}
      {active && !indeterminate && (
        <div
          className="pointer-events-none absolute inset-0 overflow-hidden rounded-full"
          style={{ clipPath: `inset(0 ${100 - pct}% 0 0)` }}
        >
          <div className="sheen absolute inset-y-0 w-1/3 animate-shimmer" style={{ '--sheen-alpha': '0.45' } as CSSProperties} />
        </div>
      )}
    </div>
  )
}

/** A one-pixel bar that sits flush against a card edge while it works. */
export function EdgeProgress({
  value,
  indeterminate,
  tone = 'accent',
}: {
  value: number
  indeterminate?: boolean
  tone?: ProgressTone
}) {
  const { t } = useMotion()
  const ratio = Math.max(0, Math.min(1, value))
  return (
    <div className="absolute inset-x-0 bottom-0 h-[2px] overflow-hidden rounded-b-lg bg-ink/[0.06]">
      {indeterminate ? (
        <div className={cn('h-full w-1/3 animate-shimmer', TONES[tone])} />
      ) : (
        <motion.div
          className={cn('h-full w-full', TONES[tone])}
          style={{ transformOrigin: 'left' }}
          initial={{ scaleX: 0 }}
          animate={{ scaleX: ratio }}
          transition={t(0.24)}
        />
      )}
    </div>
  )
}
