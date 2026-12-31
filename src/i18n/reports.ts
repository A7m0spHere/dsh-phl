import { language } from './index'
import reports from './en/reports.json'

// These legacy Rust reports contain display strings rather than message IDs.
// Match only complete, known phrases. Arguments are counts, ports or version
// tokens. Unknown details, paths and external tool output stay verbatim.
const patterns = Object.entries(reports).flatMap(([source, english]) => {
  if (!source.includes('{0}')) return []
  const pattern = source.split(/\{\d+\}/).map((part) =>
    part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  ).join('([a-zA-Z0-9._+-]+)')
  return [{ regex: new RegExp('^' + pattern + '$'), english }]
})

export function reportText(text: string): string {
  if (language() !== 'en' || !/[\u3400-\u9fff]/.test(text)) return text
  if (Object.hasOwn(reports, text) && !text.includes('{0}')) return reports[text as keyof typeof reports]
  for (const { regex, english } of patterns) {
    const match = regex.exec(text)
    if (match) return english.replace(/\{(\d+)\}/g, (_, i) => match[Number(i) + 1])
  }
  return text
}
