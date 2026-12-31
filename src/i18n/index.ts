import { create } from 'zustand'
import { messages } from './en'

export type Language = 'zh-CN' | 'en'
const storageKey = 'phl.language'

function initialLanguage(): Language {
  try {
    if (typeof window !== 'undefined' && window.localStorage.getItem(storageKey) === 'en') return 'en'
  } catch {
    // Storage may be unavailable in a private browser preview.
  }
  return 'zh-CN'
}

// Independent of the app stores: both the desktop bridge and those stores
// need localized messages before React mounts.
export const useLanguage = create<Language>(() => initialLanguage())
export const language = useLanguage.getState

export function setLanguage(next: Language) {
  try {
    window.localStorage.setItem(storageKey, next)
  } catch {
    // Switching still works for the current window.
  }
  useLanguage.setState(next, true)
}

if (typeof document !== 'undefined') {
  document.documentElement.lang = language()
  useLanguage.subscribe((value) => { document.documentElement.lang = value })
}

// Chinese source strings are the message IDs. Keep arguments out of the
// lookup so names, paths and other user data are never translated or reparsed.
// {0:s} adds a regular English plural ending for the count in slot zero.
type Message = keyof typeof messages
type ArgumentsFor<S extends string> = S extends `${string}{${number}}${infer Rest}`
  ? [unknown, ...ArgumentsFor<Rest>]
  : []

export function tr<K extends Message>(key: K, ...args: ArgumentsFor<K>): string {
  const text = language() === 'en' ? messages[key] : key
  if (!args.length) return text
  return text.replace(/\{(\d+)(:s)?\}/g, (_, index, plural) =>
    plural ? (Number(args[index]) === 1 ? '' : 's') : String(args[index]),
  )
}
