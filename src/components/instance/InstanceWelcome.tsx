import { tr } from '@/i18n'
import { Boxes, Plus } from 'lucide-react'
import { Button } from '@/components/ui'
import { useSetupStore } from '@/features/setup/setupStore'

export function InstanceWelcome() {
  return (
    <section aria-labelledby="instance-welcome-title" className="mt-4 overflow-hidden rounded-lg border border-line bg-surface">
      <div className="p-6 sm:p-8">
        <span className="mb-5 inline-flex rounded-lg bg-accent-soft p-3 text-accent-ink">
          <Boxes size={24} aria-hidden />
        </span>
        <h2 id="instance-welcome-title" className="text-xl font-semibold tracking-tight text-ink">{tr('从第一个实例开始')}</h2>
        <p className="mt-2 max-w-md text-base leading-relaxed text-ink-muted">
          {tr('为不同项目保留各自的 DSH 版本、运行时与插件。升级或试验新配置时，也能保留原来的工作环境。')}
        </p>
        <div className="mt-5 flex flex-wrap gap-2">
          <Button variant="primary" size="lg" onClick={() => useSetupStore.getState().show()}>
            <Plus size={14} />{tr('新建实例')}
          </Button>
        </div>
      </div>
      <p className="border-t border-line bg-surface-sunken px-6 py-4 text-sm text-ink-muted">
        {tr('已有 DSH 环境或配置文件？通过右上角的「导入 / 接入」接入本机 DSH，或导入整合包、模板和 Bundle。')}
      </p>
    </section>
  )
}
