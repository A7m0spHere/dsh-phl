import { expect, it } from 'vitest'
import { approvedText, SESSION_EXPORT_NAME, updateDraft } from './reviewedExport'

it('requires a fresh explicit review, without exposing ids or the raw read fallback', () => {
  const preview = { text: 'filtered A', partial: true, redactedLines: 1 }
  const open = updateDraft(null, { type: 'open', preview })
  expect(approvedText(open)).toBeNull()
  const checked = updateDraft(open, { type: 'review', value: true })
  expect(approvedText(checked)).toBe('filtered A')
  const edit = updateDraft(checked, { type: 'edit', text: ' manually edited only ' })
  expect(approvedText(edit)).toBeNull()
  const reviewedEdit = updateDraft(edit, { type: 'review', value: true })
  expect(approvedText(reviewedEdit)).toBe(' manually edited only ')
  expect(approvedText(updateDraft(reviewedEdit, { type: 'close' }))).toBeNull()
  expect(approvedText(updateDraft(reviewedEdit, { type: 'open', preview: { ...preview, text: 'other session' } }))).toBeNull()
  expect(SESSION_EXPORT_NAME).toBe('phl-session-reviewed.txt')
})

it('cannot confirm a blank or discarded draft', () => {
  expect(approvedText(updateDraft(null, { type: 'review', value: true }))).toBeNull()
  const empty = updateDraft(null, { type: 'open', preview: {text: '  ', partial: false, redactedLines: 0} })
  expect(approvedText(updateDraft(empty, { type: 'review', value: true }))).toBeNull()
})
