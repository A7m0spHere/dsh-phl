import { Languages } from 'lucide-react'
import { setLanguage, useLanguage } from '@/i18n'
import { Button, IconButton } from './Button'
import { Tooltip } from './Tooltip'

/** The target language is always readable, including on first launch. */
export function LanguageSwitch({ compact, onSwitch }: { compact?: boolean; onSwitch?: () => void }) {
  const next = useLanguage() === 'en' ? 'zh-CN' : 'en'
  const label = next === 'en' ? 'English' : '简体中文'
  const change = () => {
    setLanguage(next)
    onSwitch?.()
  }
  if (compact) {
    return (
      <Tooltip content={label} side="bottom">
        <IconButton label={label} size="sm" variant="ghost" onClick={change}>
          <Languages size={14} />
        </IconButton>
      </Tooltip>
    )
  }
  return (
    <Button variant="ghost" size="sm" lang={next} onClick={change}>
      <Languages size={14} />
      {label}
    </Button>
  )
}
