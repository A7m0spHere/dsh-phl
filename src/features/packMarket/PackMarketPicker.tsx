import { tr } from '@/i18n'
import { useState } from 'react'
import { Button, Card, Input } from '@/components/ui'
import { listPackMarket, type MarketCatalog } from '@/lib/desktopPackMarket'
import { parseThrownError } from '@/lib/errorCodes'
import { usePackStore } from '@/stores/packStore'

export function PackMarketPicker() {
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState('')
  const [catalog, setCatalog] = useState<MarketCatalog | null>(null)
  const [query, setQuery] = useState('')
  const pickMarketPack = usePackStore((state) => state.pickMarketPack)

  async function load() {
    setWaiting(true)
    setError('')
    try {
      setCatalog(await listPackMarket())
    } catch (e) {
      setCatalog(null)
      setError(parseThrownError(e).message)
    } finally {
      setWaiting(false)
    }
  }

  const term = query.trim().toLowerCase()
  const rows = (catalog?.packs ?? []).filter((pack) =>
    [pack.displayName, pack.publisher, pack.version].some((value) => value.toLowerCase().includes(term)),
  )

  return (
    <section className="mt-4 space-y-3" aria-label={tr('PackMarket 整合包')}>
      <Card className="space-y-2 p-4">
        <h2 className="text-base font-semibold text-ink">{tr('社区整合包 · PackMarket')}</h2>
        <p className="text-sm text-ink-muted">
          {tr('目录不是推荐，只展示本版可尝试预览的包。下载后会核对文件，再让你决定是否安装。')}
        </p>
        <Button variant="secondary" onClick={() => void load()} disabled={waiting}>
          {waiting ? tr('正在读取目录…') : catalog ? tr('刷新目录') : tr('浏览社区目录')}
        </Button>
      </Card>
      {error && <p className="text-sm text-ink" role="alert">{error}{tr('。仍可选择本地整合包。')}</p>}
      {catalog && (
        <>
          <Input
            aria-label={tr('筛选社区整合包')}
            placeholder={tr('按名称、发布者或版本筛选')}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          {catalog.excluded > 0 && (
            <p className="text-xs text-ink-muted">{tr('有')} {catalog.excluded} {tr('项不符合本版预览范围，未列出。')}</p>
          )}
          {rows.length === 0 && <p className="text-sm text-ink-muted">{tr('没有匹配的整合包。')}</p>}
          <ul className="space-y-2">
            {rows.map((pack) => (
              <li key={pack.id}>
                <Card className="flex flex-wrap items-center justify-between gap-2 p-3">
                  <div className="min-w-0">
                    <div className="break-words text-sm font-medium text-ink">{pack.displayName} · {pack.version}</div>
                    <p className="break-words text-xs text-ink-muted">
                      {pack.publisher} · {Math.ceil(pack.size / 1024)} KiB
                      {pack.dshVersion ? ` · DSH ${pack.dshVersion}` : ''}
                    </p>
                  </div>
                  <Button variant="secondary" disabled={waiting} onClick={() => void pickMarketPack(pack)}>
                    {tr('下载并预览')}
                  </Button>
                </Card>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
