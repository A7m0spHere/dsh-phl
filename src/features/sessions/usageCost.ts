// Display-only calculator. It does not read credentials, fetch prices or
// balances, infer subscription quota, or claim to reconstruct a provider bill.
export type UsageCurrency = 'CNY' | 'USD'

export interface UsageRateFields {
  currency: UsageCurrency
  inputPerMillion: string
  outputPerMillion: string
}

export interface UsageRates {
  currency: UsageCurrency
  /** Millionths of the chosen currency per 1,000,000 logged input tokens. */
  inputMicrosPerMillion: number
  /** Millionths of the chosen currency per 1,000,000 output tokens. */
  outputMicrosPerMillion: number
}

type ParseResult<T> = { ok: true; rates: T } | { ok: false; reason: 'missing' | 'invalid' }

export interface UsageCostRow {
  calls: number
  inputTokens: number | null
  outputTokens: number | null
}

export interface UsageCostEstimate {
  currency: UsageCurrency
  /** Subtotal for known rows only; null is not an observed zero. */
  amount: number | null
  includedCalls: number
  excludedRows: number
  coverage: 'none' | 'partial' | 'observed-subtotal'
}

const MILLION = 1_000_000
const MAX_RATE = 1_000_000
const RATE_DECIMALS = 6
const ESTIMATE_MIN_DISPLAY = 0.000001

export const USAGE_ESTIMATE_SCOPE =
  '按日志的输入和输出字段套用手填单价，未区分缓存计费，也未计入其他收费项或未记录的调用，不是真实账单。'

function isCurrency(value: unknown): value is UsageCurrency {
  return value === 'CNY' || value === 'USD'
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseRate(value: string): number | null {
  const v = value.trim()
  // Parse decimal fields exactly: avoid parseFloat truncation, locale
  // ambiguity, scientific notation, Infinity, and fractional JS rounding.
  if (!/^\d{1,7}(?:\.\d{1,6})?$/.test(v)) return null
  const [integer, fraction = ''] = v.split('.')
  const micros = Number(integer) * MILLION + Number(fraction.padEnd(RATE_DECIMALS, '0'))
  return micros <= MAX_RATE * MILLION ? micros : null
}

export function parseUsageRates(fields: UsageRateFields): ParseResult<UsageRates> {
  if (!isCurrency(fields.currency)) return { ok: false, reason: 'invalid' }
  if (!fields.inputPerMillion.trim() || !fields.outputPerMillion.trim()) {
    return { ok: false, reason: 'missing' }
  }
  const inputMicrosPerMillion = parseRate(fields.inputPerMillion)
  const outputMicrosPerMillion = parseRate(fields.outputPerMillion)
  if (inputMicrosPerMillion == null || outputMicrosPerMillion == null) {
    return { ok: false, reason: 'invalid' }
  }
  return {
    ok: true,
    rates: { currency: fields.currency, inputMicrosPerMillion, outputMicrosPerMillion },
  }
}

function validRates(rates: UsageRates): boolean {
  return (
    isCurrency(rates.currency) &&
    count(rates.inputMicrosPerMillion) &&
    count(rates.outputMicrosPerMillion) &&
    rates.inputMicrosPerMillion <= MAX_RATE * MILLION &&
    rates.outputMicrosPerMillion <= MAX_RATE * MILLION
  )
}

/**
 * The caller scopes rows to the provider/model for which the user entered
 * rates. Never apply one model's price to a mixed-model total implicitly.
 * Missing or unreliable rows contribute no cost and are counted as excluded.
 * Seeded/replayed and unrecorded calls stay out of the provider bill claim.
 */
export function estimateUsageCost(
  rows: readonly UsageCostRow[],
  rates: UsageRates,
  sourcePartial = false,
): UsageCostEstimate {
  let totalPicoCurrency = 0n
  let includedCalls = 0
  let excludedRows = 0
  if (!validRates(rates)) {
    return { currency: rates.currency, amount: null, includedCalls, excludedRows: rows.length, coverage: 'none' }
  }
  for (const { calls, inputTokens, outputTokens } of rows) {
    if (calls === 0 && inputTokens === 0 && outputTokens === 0) continue
    if (
      !count(calls) || calls === 0 ||
      !count(inputTokens) || !count(outputTokens) ||
      !Number.isSafeInteger(includedCalls + calls)
    ) {
      excludedRows += 1
      continue
    }
    totalPicoCurrency +=
      BigInt(inputTokens) * BigInt(rates.inputMicrosPerMillion) +
      BigInt(outputTokens) * BigInt(rates.outputMicrosPerMillion)
    includedCalls += calls
  }
  return {
    currency: rates.currency,
    amount: includedCalls > 0 ? Number(totalPicoCurrency) / (MILLION * MILLION) : null,
    includedCalls,
    excludedRows,
    coverage: includedCalls === 0 ? 'none' : sourcePartial || excludedRows > 0 ? 'partial' : 'observed-subtotal',
  }
}

export interface ModelUsageCostRow extends UsageCostRow {
  provider: string | null
  model: string | null
}

type ScopedUsageCostEstimate =
  | { ok: true; estimate: UsageCostEstimate }
  | { ok: false; reason: 'unknown-provider-model' | 'no-matching-usage' }

/** Makes the pricing scope check reusable in displays; do not silently price unknown models. */
export function estimateUsageCostForModel(
  rows: readonly ModelUsageCostRow[],
  scope: { provider: string | null; model: string | null },
  rates: UsageRates,
  sourcePartial = false,
): ScopedUsageCostEstimate {
  if (!scope.provider?.trim() || !scope.model?.trim()) {
    return { ok: false, reason: 'unknown-provider-model' }
  }
  const scoped = rows.filter(({ provider, model }) => provider === scope.provider && model === scope.model)
  if (scoped.length === 0) return { ok: false, reason: 'no-matching-usage' }
  return {
    ok: true,
    estimate: estimateUsageCost(scoped, rates, sourcePartial || rows.some(({ provider, model }) => !provider || !model)),
  }
}

/** The smallest positive amount still shows as positive rather than ¥0.00. */
export function formatUsageCostAmount(estimate: UsageCostEstimate, locale = 'zh-CN'): string | null {
  if (estimate.amount == null || !Number.isFinite(estimate.amount) || estimate.amount < 0) return null
  const fmt = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: estimate.currency,
    currencyDisplay: 'code',
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  })
  return estimate.amount > 0 && estimate.amount < ESTIMATE_MIN_DISPLAY
    ? `< ${fmt.format(ESTIMATE_MIN_DISPLAY)}`
    : fmt.format(estimate.amount)
}

export type ManualUsageUnit = 'tokens' | 'requests' | 'credits' | UsageCurrency

export interface ManualUsageSnapshotFields {
  unit: ManualUsageUnit
  remaining: string
  /** Timestamp when the displayed provider balance/allowance was observed. */
  observedAtMs: number
}

export interface ManualUsageSnapshot {
  source: 'manual'
  unit: ManualUsageUnit
  remaining: number
  observedAtMs: number
}

/** Optional separately entered observation. Not a balance API or a live value. */
export function parseManualUsageSnapshot(fields: ManualUsageSnapshotFields): ManualUsageSnapshot | null {
  const { unit, observedAtMs } = fields
  const raw = fields.remaining.trim()
  if (!count(observedAtMs) || observedAtMs > 8.64e15) return null
  let remaining: number
  if (unit === 'requests' || unit === 'tokens') {
    if (!/^\d{1,16}$/.test(raw) || !count(Number(raw))) return null
    remaining = Number(raw)
  } else if (unit === 'credits' || isCurrency(unit)) {
    const micros = parseRate(raw)
    if (micros == null) return null
    remaining = micros / MILLION
  } else {
    return null
  }
  return { source: 'manual', unit, remaining, observedAtMs }
}
