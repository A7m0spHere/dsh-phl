import { tr } from '@/i18n'
import { useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import {
  ArrowRight,
  Blocks,
  Boxes,
  Check,
  Cpu,
  KeyRound,
  Settings,
  Layers,
  Package,
  Play,
  ShieldCheck,
} from 'lucide-react'
import { cn } from '@/lib/cn'
import { hueTone } from '@/lib/hue'
import { useMotion, MODAL_SCRIM, MODAL_Z } from '@/lib/motion'
import { useIsDark, useSettingsStore, useUIStore } from '@/stores'
import { Badge, Button, Chip } from '@/components/ui'
import { InstanceTile } from '@/components/instance/InstanceTile'
import { useSetupStore } from '@/features/setup/setupStore'
import { useInstanceStore } from '@/stores/instanceStore'
import { Logo } from './Logo'

/* ------------------------------------------------------------------ *
 * illustrations — built from the app's own primitives, so the guide
 * teaches the actual interface rather than a picture of one
 * ------------------------------------------------------------------ */

function ProblemArt() {
  const dark = useIsDark()
  return (
    <div className="space-y-2">
      <div className="rounded-lg bg-surface-sunken p-3 ring-1 ring-inset ring-line">
        <div className="mb-2 text-2xs font-semibold uppercase tracking-wider text-ink-faint">
          {tr('没有 PHL 的时候')}
        </div>
        <div className="flex items-center gap-2 text-sm">
          <Chip>{tr('全局 DSH')}</Chip>
          <ArrowRight size={12} className="text-ink-faint" />
          <Chip>{tr('升级到 rc.8')}</Chip>
          <ArrowRight size={12} className="text-ink-faint" />
          <span className="text-danger">{tr('旧版本环境被覆盖')}</span>
        </div>
        <p className="mt-2 text-sm leading-relaxed text-ink-faint">
          {tr('想回到 rc.5 复现一个问题，就得把整套环境再装一遍；插件和配置也早就混在一起了。')}
        </p>
      </div>

      <div className="rounded-lg bg-accent-soft/50 p-3 ring-1 ring-inset ring-accent/15">
        <div className="mb-2 text-2xs font-semibold uppercase tracking-wider text-accent-ink">
          {tr('有了 PHL')}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {[
            { name: 'Production', hue: 3, v: 'rc.7' },
            { name: 'Plugin Dev', hue: 0, v: 'rc.7' },
            { name: 'Legacy Test', hue: 4, v: 'rc.5' },
          ].map((i) => {
            const tone = hueTone(i.hue, dark)
            return (
              <span
                key={i.name}
                className="inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-2xs"
                style={{ background: tone.soft, color: tone.text }}
              >
                <span className="h-[5px] w-[5px] rounded-full" style={{ background: tone.solid }} />
                {i.name}
                <span className="opacity-70">DSH {i.v}</span>
              </span>
            )
          })}
        </div>
        <p className="mt-2 text-sm leading-relaxed text-ink-muted">
          {tr('三套环境同时存在、可以同时运行，互相之间不会污染。')}
        </p>
      </div>
    </div>
  )
}

function InstanceArt() {
  return (
    <div className="rounded-lg bg-surface p-3 ring-1 ring-inset ring-line">
      <div className="flex items-center gap-2.5">
        <InstanceTile name="Plugin Development" hue={0} status="running" size={32} />
        <div className="min-w-0">
          <div className="text-base font-medium text-ink">Plugin Development</div>
          <div className="text-sm text-ink-faint">{tr('一个实例 = 一整套独立环境')}</div>
        </div>
      </div>

      <div className="mt-3 grid gap-1.5 sm:grid-cols-2">
        {[
          { icon: <Package size={12} />, k: tr('DSH 版本'), v: '0.1.0-rc.7' },
          { icon: <Cpu size={12} />, k: 'Runtime', v: 'Node 22' },
          { icon: <Blocks size={12} />, k: tr('插件'), v: tr('12 个') },
          { icon: <Layers size={12} />, k: 'DSH_HOME', v: tr('独立目录') },
          { icon: <ShieldCheck size={12} />, k: tr('Profile / 配置'), v: tr('不共享') },
          { icon: <Play size={12} />, k: tr('端口'), v: ':3081' },
        ].map((row) => (
          <div
            key={row.k}
            className="flex items-center gap-2 rounded-sm bg-surface-sunken px-2 py-1.5 text-sm"
          >
            <span className="text-ink-faint">{row.icon}</span>
            <span className="text-ink-muted">{row.k}</span>
            <span className="ml-auto font-medium text-ink">{row.v}</span>
          </div>
        ))}
      </div>

      <p className="mt-2.5 text-sm leading-relaxed text-ink-faint">
        {tr('删除实例时，这些东西会一起被清掉，不会在系统里留下残留。')}
      </p>
    </div>
  )
}

function NavArt() {
  return (
    <div className="space-y-1.5">
      {[
        {
          icon: <Boxes size={13} />,
          k: tr('实例'),
          v: tr('主页。看状态、启动、停止、新建。日常只用这一页。'),
        },
        {
          icon: <Package size={13} />,
          k: tr('环境'),
          v: tr('管理 DSH 版本与 Node 运行时。多个版本可以同时安装。'),
        },
        {
          icon: <Blocks size={13} />,
          k: tr('插件'),
          v: tr('装插件。注意左边要先选「装到哪个实例」。'),
        },
        {
          icon: <KeyRound size={13} />,
          k: tr('模型'),
          v: tr('设置供应商、API 密钥与默认模型，按需同步给实例。'),
        },
        {
          icon: <Settings size={13} />,
          k: tr('设置'),
          v: tr('调整启动选项、存储位置与外观。'),
        },
      ].map((row) => (
        <div
          key={row.k}
          className="flex gap-2.5 rounded-lg bg-surface px-3 py-2 ring-1 ring-inset ring-line"
        >
          <span className="mt-[3px] shrink-0 text-accent-ink">{row.icon}</span>
          <div className="min-w-0">
            <div className="text-base font-medium text-ink">{row.k}</div>
            <div className="mt-0.5 text-sm leading-relaxed text-ink-muted">{row.v}</div>
          </div>
        </div>
      ))}
      <p className="px-1 pt-1 text-sm leading-relaxed text-ink-faint">
        {tr('在左侧栏切换分类和筛选条件，在右侧查看内容。')}
      </p>
    </div>
  )
}

function StartArt() {
  return (
    <div className="space-y-2">
      <ol className="space-y-1.5">
        {[
          tr('在实例页选择「新建实例」'),
          tr('确认实例名称与 DSH 版本，Node 会自动匹配'),
          tr('选择「创建并启动」打开 WebUI，或选择「仅创建」'),
        ].map((step, i) => (
          <li
            key={step}
            className="flex items-center gap-2.5 rounded-lg bg-surface px-3 py-2 ring-1 ring-inset ring-line"
          >
            <span className="num flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent-soft text-2xs font-semibold text-accent-ink">
              {i + 1}
            </span>
            <span className="text-base text-ink">{step}</span>
          </li>
        ))}
      </ol>

      <div className="rounded-lg bg-surface-sunken p-3 ring-1 ring-inset ring-line">
        <div className="mb-1.5 text-2xs font-semibold uppercase tracking-wider text-ink-faint">
          {tr('几个有用的快捷键')}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-ink-muted">
          <span>
            <b className="font-mono text-ink">Ctrl K</b> {tr('快速跳转')}
          </span>
          <span>
            <b className="font-mono text-ink">Ctrl ,</b> {tr('打开设置')}
          </span>
          <span>
            <b className="font-mono text-ink">Esc</b> {tr('关闭弹窗与返回')}
          </span>
        </div>
        <p className="mt-1.5 text-sm text-ink-faint">
          {tr('完整清单在「设置 → 快捷键」里，随时可以翻。')}
        </p>
      </div>

      <div className="rounded-lg bg-warn/[0.08] p-3 text-sm leading-relaxed text-ink-muted ring-1 ring-inset ring-warn/20">
        {tr('桌面版会将下载的组件保存在本机。启动实例会占用端口，停止实例会终止整个进程树。')}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */

interface Step {
  id: string
  title: string
  lead: string
  art: ReactNode
}

const STEPS: Step[] = [
  {
    id: 'why',
    get title() { return tr('PHL 解决什么问题') },
    get lead() { return tr('让多个 DSH 版本在同一台机器上共存，而不是互相覆盖。') },
    art: <ProblemArt />,
  },
  {
    id: 'instance',
    get title() { return tr('实例是这里的核心') },
    get lead() { return tr('你管理的不是「某个 DSH 版本」，而是一整套固定下来的运行环境。') },
    art: <InstanceArt />,
  },
  {
    id: 'nav',
    get title() { return tr('五个页面分别做什么') },
    get lead() { return tr('顶部是主导航，左侧那一栏属于当前页面。') },
    art: <NavArt />,
  },
  {
    id: 'start',
    get title() { return tr('从这里开始') },
    get lead() { return tr('新建实例时可在高级设置里调整 Node、端口和模型配置。') },
    art: <StartArt />,
  },
]

/**
 * First-run guide. It runs on the app's own components rather than static
 * images, so what the user sees here is literally what they will meet on the
 * next screen — and it stays correct when the design changes.
 */
export function GuideOverlay() {
  const open = useUIStore((s) => s.guideOpen)
  const setOpen = useUIStore((s) => s.setGuideOpen)
  const markSeen = useSettingsStore((s) => s.markGuideSeen)
  const [index, setIndex] = useState(0)
  const { t, overlay, pop, scale } = useMotion()
  const needsSetup = useInstanceStore((s) => s.instances.length === 0)

  const step = STEPS[index]
  const last = index === STEPS.length - 1

  const finish = () => {
    markSeen()
    setOpen(false)
    setIndex(0)
  }

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="guide"
          className={`fixed inset-0 ${MODAL_Z} flex items-center justify-center p-6`}
        >
          <motion.div
            variants={overlay}
            initial="hidden"
            animate="show"
            exit="out"
            className={MODAL_SCRIM}
          />

          <motion.div
            variants={pop}
            initial="hidden"
            animate="show"
            exit="out"
            role="dialog"
            aria-modal="true"
            aria-labelledby="phl-guide-title"
            className="relative flex max-h-full w-[520px] flex-col overflow-hidden rounded-xl bg-surface-raised shadow-pop ring-1 ring-inset ring-line"
          >
            <header className="flex items-center gap-2.5 border-b border-line px-4 py-3">
              <Logo size={20} />
              <div className="min-w-0 flex-1">
                <div id="phl-guide-title" className="text-base font-semibold tracking-tight text-ink">
                  {tr('欢迎使用 PHL')}
                </div>
                <div className="text-2xs text-ink-faint">DSH Instance &amp; Runtime Manager</div>
              </div>
              <Badge tone="neutral">
                {index + 1} / {STEPS.length}
              </Badge>
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={step.id}
                  initial={{ opacity: 0, x: scale === 0 ? 0 : 14 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: scale === 0 ? 0 : -10 }}
                  transition={t(0.2)}
                >
                  <h2 className="text-lg font-semibold tracking-tight text-ink">{step.title}</h2>
                  <p className="mb-3 mt-1 text-sm leading-relaxed text-ink-muted">{step.lead}</p>
                  {step.art}
                </motion.div>
              </AnimatePresence>
            </div>

            <footer className="flex items-center gap-2 border-t border-line bg-surface-sunken/60 px-4 py-2.5">
              <div className="flex items-center">
                {STEPS.map((s, i) => (
                  // The dot reads 6px but the button's real hit area is 16px —
                  // the visual is the pip, the target is its padding.
                  <button
                    key={s.id}
                    aria-label={s.title}
                    onClick={() => setIndex(i)}
                    className="flex h-4 w-4 items-center justify-center"
                  >
                    <span
                      className={cn(
                        'h-1.5 rounded-full transition-all duration-200',
                        i === index ? 'w-4 bg-accent' : 'w-1.5 bg-ink/15 hover:bg-ink/30',
                      )}
                    />
                  </button>
                ))}
              </div>

              <div className="ml-auto flex items-center gap-1.5">
                <Button variant="ghost" size="md" onClick={finish}>
                  {tr('跳过')}
                </Button>
                {index > 0 && (
                  <Button variant="secondary" size="md" onClick={() => setIndex(index - 1)}>
                    {tr('上一步')}
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="md"
                  className="min-w-[74px]"
                  onClick={() => {
                    if (!last) setIndex(index + 1)
                    else {
                      finish()
                      if (needsSetup) useSetupStore.getState().show()
                    }
                  }}
                >
                  {last ? (
                    <>
                      <Check size={12} /> {needsSetup ? tr('新建实例') : tr('开始使用')}
                    </>
                  ) : (
                    <>
                      {tr('下一步')} <ArrowRight size={12} />
                    </>
                  )}
                </Button>
              </div>
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
