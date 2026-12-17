import type { SessionExportPreview } from '@/lib/desktopSessions'

export type Draft = { text: string; partial: boolean; redactedLines: number; reviewed: boolean }
export type DraftAction =
  | { type: 'open'; preview: SessionExportPreview }
  | { type: 'edit'; text: string }
  | { type: 'review'; value: boolean }
  | { type: 'close' }

// Changes invalidate consent; only the visible reviewed draft is eligible for output.
export function updateDraft(draft: Draft | null, action: DraftAction): Draft | null {
  switch (action.type) {
    case 'close': return null
    case 'open': return { text: action.preview.text, partial: action.preview.partial, redactedLines: action.preview.redactedLines, reviewed: false }
    case 'edit': return draft && { ...draft, text: action.text, reviewed: false }
    case 'review': return draft && { ...draft, reviewed: action.value && draft.text.trim().length > 0 }
  }
}

export function approvedText(draft: Draft | null): string | null {
  return draft?.reviewed && draft.text.trim().length ? draft.text : null
}

export const SESSION_EXPORT_NAME = 'phl-session-reviewed.txt'
export function downloadReviewedText(text: string) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
  const href = URL.createObjectURL(blob)
  const link = document.createElement('a')
  try {
    link.href = href
    link.download = SESSION_EXPORT_NAME
    document.body.appendChild(link)
    link.click()
  } finally {
    link.remove()
    // Give the desktop webview time to take the download before freeing its URL.
    window.setTimeout(() => URL.revokeObjectURL(href), 2500)
  }
}
