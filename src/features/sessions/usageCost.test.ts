import { describe, expect, it } from 'vitest'
import {
  estimateUsageCost,
  estimateUsageCostForModel,
  formatUsageCostAmount,
  parseManualUsageSnapshot,
  parseUsageRates,
  type UsageRates,
} from './usageCost'

function rates(inputPerMillion: string, outputPerMillion: string): UsageRates {
  const parsed = parseUsageRates({ currency: 'CNY', inputPerMillion, outputPerMillion })
  if (!parsed.ok) throw new Error('unexpected rate rejection')
  return parsed.rates
}

describe('usage estimate', () => {
  it('computes explicit per-million logged input and output rates in one currency', () => {
    const estimate = estimateUsageCost(
      [{ calls: 50, inputTokens: 1_250_000, outputTokens: 250_000 }],
      rates('0.8', '2.4'),
    )
    expect(estimate).toEqual({
      currency: 'CNY',
      amount: 1.6,
      includedCalls: 50,
      excludedRows: 0,
      coverage: 'observed-subtotal',
    })
  })

  it('preserves missing, invalid, and explicitly zero rates', () => {
    expect(parseUsageRates({ currency: 'USD', inputPerMillion: ' ', outputPerMillion: '0' }))
      .toEqual({ ok: false, reason: 'missing' })
    for (const invalid of ['-1', '+2', 'NaN', '1e6', '1,000', '1.', '0.0000001', '1000000.000001']) {
      expect(parseUsageRates({ currency: 'CNY', inputPerMillion: invalid, outputPerMillion: '0' }))
        .toEqual({ ok: false, reason: 'invalid' })
    }
    expect(estimateUsageCost([{ calls: 1, inputTokens: 10, outputTokens: 10 }], rates('0', '0')).amount)
      .toBe(0)
  })

  it('leaves an absent or unpriced history unknown rather than zero', () => {
    const price = rates('0.8', '2.4')
    for (const history of [
      [],
      [{ calls: 0, inputTokens: 0, outputTokens: 0 }],
      [{ calls: 10, inputTokens: null, outputTokens: 0 }],
      [{ calls: 1, inputTokens: -1, outputTokens: 4 }],
    ]) {
      const estimate = estimateUsageCost(history, price)
      expect(estimate.amount).toBeNull()
      expect(estimate.coverage).toBe('none')
      expect(formatUsageCostAmount(estimate)).toBeNull()
    }
  })

  it('labels an incomplete subtotal even when known rows cost zero', () => {
    const result = estimateUsageCost([
      { calls: 5, inputTokens: 0, outputTokens: 0 },
      { calls: 1, inputTokens: 10, outputTokens: null },
      { calls: 2, inputTokens: Number.MAX_SAFE_INTEGER + 1, outputTokens: 10 },
    ], rates('1', '1'))
    expect(result).toMatchObject({ amount: 0, coverage: 'partial', excludedRows: 2, includedCalls: 5 })
    expect(estimateUsageCost([{ calls: 1, inputTokens: 0, outputTokens: 0 }], rates('1', '1'), true).coverage)
      .toBe('partial')
  })

  it('does not round a positive tiny estimate into an apparent zero', () => {
    const estimate = estimateUsageCost([{ calls: 1, inputTokens: 1, outputTokens: 0 }], rates('0.000001', '0'))
    expect(estimate.amount).toBe(1e-12)
    expect(formatUsageCostAmount(estimate, 'en-US')).toMatch(/^< CNY\s+0\.000001$/)
  })

  it('keeps summed rate units exact before display conversion', () => {
    const estimate = estimateUsageCost([
      { calls: 1, inputTokens: 1_000_000, outputTokens: 0 },
      { calls: 1, inputTokens: 0, outputTokens: 1_000_000 },
    ], rates('0.1', '0.2'))
    expect(estimate.amount).toBe(0.3)
  })

  it('prices one exact provider/model pair and reports unknown/unmatched scopes', () => {
    const selected = { provider: 'gateway-a', model: 'same-model' }
    const rows = [
      { ...selected, calls: 1, inputTokens: 1_000_000, outputTokens: 0 },
      { ...selected, provider: 'gateway-b', calls: 1, inputTokens: 5_000_000, outputTokens: 0 },
      { ...selected, provider: null, calls: 1, inputTokens: 2_000_000, outputTokens: 0 },
    ]
    const price = rates('2', '3')
    expect(estimateUsageCostForModel(rows, selected, price))
      .toMatchObject({ ok: true, estimate: { amount: 2, includedCalls: 1, coverage: 'partial' } })
    expect(estimateUsageCostForModel(rows, { ...selected, provider: null }, price))
      .toEqual({ ok: false, reason: 'unknown-provider-model' })
    expect(estimateUsageCostForModel(rows, { ...selected, model: 'other' }, price))
      .toEqual({ ok: false, reason: 'no-matching-usage' })
  })

  it('refuses unchecked or malformed rates provided outside the parser', () => {
    const estimate = estimateUsageCost(
      [{ calls: 1, inputTokens: 2000, outputTokens: 2000 }],
      { currency: 'USD', inputMicrosPerMillion: Number.POSITIVE_INFINITY, outputMicrosPerMillion: 0 },
    )
    expect(estimate).toMatchObject({ amount: null, includedCalls: 0, excludedRows: 1, coverage: 'none' })
  })
})

describe('separate manually recorded remaining amount', () => {
  const observedAtMs = Date.UTC(2026, 11, 18, 0)
  it('preserves units, provenance, explicit zero and timestamp', () => {
    expect(parseManualUsageSnapshot({ unit: 'requests', remaining: '0', observedAtMs }))
      .toEqual({ source: 'manual', unit: 'requests', remaining: 0, observedAtMs })
    expect(parseManualUsageSnapshot({ unit: 'USD', remaining: '2.40', observedAtMs }))
      .toEqual({ source: 'manual', unit: 'USD', remaining: 2.4, observedAtMs })
    expect(parseManualUsageSnapshot({ unit: 'tokens', remaining: '5000000', observedAtMs })?.remaining)
      .toBe(5_000_000)
  })

  it('cannot infer a missing balance or allow fractional token/request observations', () => {
    expect(parseManualUsageSnapshot({ unit: 'credits', remaining: '', observedAtMs })).toBeNull()
    expect(parseManualUsageSnapshot({ unit: 'requests', remaining: '0.1', observedAtMs })).toBeNull()
    expect(parseManualUsageSnapshot({ unit: 'USD', remaining: '2', observedAtMs: NaN })).toBeNull()
    expect(parseManualUsageSnapshot({ unit: 'tokens', remaining: '9007199254740992', observedAtMs })).toBeNull()
  })
})
