import { language, tr } from '@/i18n'
import type { ApiModelRef, ModelMetadataBatch, ModelMetadataField } from '@/types'

export const metadataFields: ModelMetadataField[] = ['name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts']
/**
 * A model is an enrichment candidate when a field is unset OR when it only
 * carries compat-guess provenance (`fallback`): the first enrich of a brand
 * new model fills guesses, and once the catalogs learn the release the guess
 * must be revisited — otherwise "未找到" would never be repairable by a later
 * run. `manual` and catalog values are settled facts and never re-opened.
 */
export const hasMissingMetadata = (model: ApiModelRef) =>
  metadataFields.some(
    (field) => model[field] === undefined || model.metadataSources?.[field] === 'fallback',
  )

export function editModelField<K extends ModelMetadataField>(model: ApiModelRef, field: K, value: ApiModelRef[K]): ApiModelRef {
  const metadataSources = { ...model.metadataSources }
  if (value === undefined) delete metadataSources[field]
  else metadataSources[field] = 'manual'
  return { ...model, [field]: value, metadataSources }
}

export function metadataSummary(batch: ModelMetadataBatch): string {
  if (batch.catalogStatus === 'mock') return tr('浏览器预览不查询模型目录；请在桌面端补全。')
  const matched = batch.results.filter((r) => r.matched).length
  const changed = batch.results.filter((r) => r.changed).length
  const ambiguous = batch.results.filter((r) => r.ambiguous).length
  const status = batch.catalogStatus === 'stale' ? ' ' + tr('· 使用旧缓存') : batch.catalogStatus === 'unavailable' ? ' ' + tr('· 目录暂不可用') : ''
  return tr('已识别 {0} 个模型，补全 {1} 个，{2} 个未找到{3}{4}', matched, changed, batch.results.length - matched, ambiguous ? tr('（含 {0} 个匹配歧义）', ambiguous) : '', status)
}

function capacity(value: number): string {
  // Exact powers only: never round 400000 up to 400K (=409600).
  if (value >= 1048576 && value % 1048576 === 0) return `${value / 1048576}M`
  if (value >= 1024 && value % 1024 === 0) return `${value / 1024}K`
  return value.toLocaleString(language())
}

export function modelCapabilities(model: ApiModelRef): string {
  return [
    model.contextWindow !== undefined && tr('{0} 上下文', capacity(model.contextWindow)),
    model.maxTokens !== undefined && tr('{0} 输出', capacity(model.maxTokens)),
    model.input && model.input.map((v) => v === 'image' ? tr('图片') : tr('文本')).join(' / '),
    model.reasoningEfforts === false ? tr('无思考') : model.reasoningEfforts ? tr('思考 {0}', Object.keys(model.reasoningEfforts).join(' / ')) : tr('思考未声明'),
  ].filter(Boolean).join(' · ')
}

export function modelSources(model: ApiModelRef): string {
  const sources = new Set(metadataFields.filter((key) => model[key] !== undefined).map((key) => model.metadataSources?.[key] ?? 'manual'))
  return [...sources]
    .map((source) =>
      source === 'fallback'
        ? tr('默认兼容值')
        : source === 'manual'
          ? tr('已有 / 手动配置')
          : source === 'openrouter'
            ? tr('OpenRouter 目录')
            : 'models.dev',
    )
    .join(' + ')
}
