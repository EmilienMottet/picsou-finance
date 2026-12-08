import { useId, useState } from 'react'
import { NativeSelect } from '@/components/shared/NativeSelect'
import { useTranslation } from 'react-i18next'
import { Plus, X } from '@phosphor-icons/react'
import { NumericInput } from '@/components/shared/NumericInput'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { useClassifyHolding, useHoldingClassification } from '@/features/analysis/hooks'
import { extractErrorMessage } from '@/lib/errors'
import { cn, formatPercent, parseAmount, translateCountryName } from '@/lib/utils'
import type {
  ClassificationWeight,
  HoldingClassificationRequest,
  HoldingClassificationView,
  WealthTier,
} from '@/types/api'

/**
 * The Morningstar sectors, in the order the breakdown legend uses. These are the same keys the
 * ETF look-through already emits, so a hand-classified share lands in the very same bucket as a
 * fund's slice rather than starting a parallel vocabulary.
 */
const SECTOR_KEYS = [
  'technology',
  'communication_services',
  'consumer_cyclical',
  'consumer_defensive',
  'healthcare',
  'industrials',
  'utilities',
  'basic_materials',
  'energy',
  'financial_services',
  'real_estate',
] as const

/**
 * Where a holding no data source covers can go.
 *
 * <p>Offered apart from the real sectors and regions because it is a different kind of answer:
 * an ELTIF or an unquoted fund is not badly classified, it is outside the listed world
 * altogether. Without these it would sit in the "to classify" list forever, dragging coverage
 * down and implying a lookup that will never succeed.
 */
const UNLISTED_SECTOR = 'private_equity'
const UNLISTED_COUNTRY = 'XU'

/** The countries the breakdown already knows how to name, ISO 3166-1 alpha-2. */
const COUNTRY_KEYS = [
  'US', 'FR', 'DE', 'GB', 'NL', 'CH', 'IE', 'LU', 'BE', 'ES', 'IT', 'SE', 'DK', 'FI', 'NO',
  'CA', 'JP', 'CN', 'HK', 'KR', 'TW', 'IN', 'SG', 'AU', 'BR',
] as const

const TIER_KEYS: WealthTier[] = [
  'SAFETY_NET',
  'REAL_ESTATE',
  'EQUITY',
  'CRYPTO',
  'ALTERNATIVE',
]

/** The select value that stands for "weights, below" instead of one key. Never sent to the API. */
const DETAILED = '__detailed__'

/** One line of a hand-entered composition, as typed. */
interface WeightRow {
  key: string
  percent: string
}

/** A row's share in thousandths of a percent, the precision the API stores, so sums stay exact. */
function thousandths(row: WeightRow): number {
  const percent = parseAmount(row.percent)
  return percent > 0 ? Math.round(percent * 1000) : 0
}

function toRows(weights: ClassificationWeight[] | null | undefined): WeightRow[] {
  return (weights ?? []).map((weight) => ({ key: weight.key, percent: String(weight.percent) }))
}

/** The rows that carry a share; a line left empty says nothing and is not sent. */
function toWeights(rows: WeightRow[]): ClassificationWeight[] {
  return rows
    .filter((row) => thousandths(row) > 0)
    .map((row) => ({ key: row.key, percent: thousandths(row) / 1000 }))
}

/** The most entries the API takes on one axis. */
const MAX_WEIGHTS = 30

function exceeds(rows: WeightRow[]): boolean {
  return rows.reduce((sum, row) => sum + thousandths(row), 0) > 100_000
}

/**
 * Whether a line holds something typed that is not a share the API takes: nothing above zero, or
 * more than three decimals. A line left empty is not flawed, it is ignored.
 */
function flawed(row: WeightRow): boolean {
  if (row.percent.trim() === '') return false
  const percent = parseAmount(row.percent)
  return !(percent > 0) || Math.abs(percent * 1000 - Math.round(percent * 1000)) > 1e-6
}

/**
 * Whether the lines cannot be saved as a composition: no share at all, a flawed line, or more
 * than 100 % together. Saving them would clear the axis without a word.
 */
function unusable(rows: WeightRow[]): boolean {
  return toWeights(rows).length === 0 || rows.some(flawed) || exceeds(rows)
}

/** A share at the precision it was typed, so 100.04 % never reads "100.0 %" beside its error. */
function formatShare(thousandthsOfPercent: number): string {
  const fractionDigits =
    thousandthsOfPercent % 100 === 0 ? 1 : thousandthsOfPercent % 10 === 0 ? 2 : 3
  return formatPercent(thousandthsOfPercent / 1000, { fractionDigits })
}

/**
 * A fund's composition on one axis, typed from its factsheet: one line per sector or country.
 *
 * <p>What the lines leave below 100 % is shown as the last, read-only line, because that is what
 * the breakdown does with it: it counts as "Others", like the tail of a published look-through.
 */
function WeightsEditor({
  axis,
  rows,
  onChange,
  keys,
  labelOf,
}: {
  axis: string
  rows: WeightRow[]
  onChange: (rows: WeightRow[]) => void
  keys: readonly string[]
  labelOf: (key: string) => string
}) {
  const { t } = useTranslation()
  const hint = useId()
  const total = rows.reduce((sum, row) => sum + thousandths(row), 0)
  const over = exceeds(rows)
  const unused = keys.filter((key) => !rows.some((row) => row.key === key))
  const update = (index: number, change: Partial<WeightRow>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...change } : row)))

  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <div key={index} className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <NativeSelect
              aria-label={t('analysis.classification.weightKey', { axis, index: index + 1 })}
              value={row.key}
              onChange={(e) => update(index, { key: e.target.value })}
            >
              {/* A key saved through the API may be one this list does not offer: keep it. */}
              {[
                ...(keys.includes(row.key) ? [] : [row.key]),
                ...keys.filter((key) => key === row.key || unused.includes(key)),
              ].map((key) => (
                <option key={key} value={key}>
                  {labelOf(key)}
                </option>
              ))}
            </NativeSelect>
          </div>
          <NumericInput
            className="w-24 shrink-0"
            aria-label={t('analysis.classification.weightPercent', { name: labelOf(row.key) })}
            aria-invalid={flawed(row) || undefined}
            aria-describedby={flawed(row) ? hint : undefined}
            value={row.percent}
            onChange={(e) => update(index, { percent: e.target.value })}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('analysis.classification.removeWeight', { name: labelOf(row.key) })}
            onClick={() => onChange(rows.filter((_, i) => i !== index))}
          >
            <X />
          </Button>
        </div>
      ))}
      {total > 0 && total < 100_000 && (
        <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
          <span>{t('holdings.insight.others')}</span>
          <span>{formatShare(100_000 - total)}</span>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={unused.length === 0 || rows.length >= MAX_WEIGHTS}
          onClick={() => onChange([...rows, { key: unused[0], percent: '' }])}
        >
          <Plus />
          {t('analysis.classification.addWeight')}
        </Button>
        <span className={cn('text-sm', over ? 'text-destructive' : 'text-muted-foreground')}>
          {t('analysis.targets.sum', {
            value: formatShare(total),
            max: formatPercent(100, { fractionDigits: 0 }),
          })}
        </span>
      </div>
      {rows.some(flawed) && (
        <p id={hint} role="alert" className="text-sm text-destructive">
          {t('analysis.classification.weightFlawed')}
        </p>
      )}
      {over && (
        <p role="alert" className="text-sm text-destructive">
          {t('analysis.classification.weightsOver')}
        </p>
      )}
    </div>
  )
}

/**
 * The editor body, mounted only once the current classification has loaded and keyed on it, so
 * every field can seed from a lazy `useState` initializer instead of an effect — the shape the
 * React Compiler's `set-state-in-effect` rule requires, and what the sibling modals already do.
 */
function ClassificationForm({
  current,
  saving,
  onSubmit,
  onClose,
}: {
  current: HoldingClassificationView
  saving: boolean
  onSubmit: (body: HoldingClassificationRequest) => void
  onClose: () => void
}) {
  const { t, i18n } = useTranslation()
  const language = i18n?.resolvedLanguage ?? i18n?.language

  const [sector, setSector] = useState(() =>
    current.sectorWeights?.length ? DETAILED : (current.sectorKey ?? ''),
  )
  const [country, setCountry] = useState(() =>
    current.countryWeights?.length ? DETAILED : (current.countryKey ?? ''),
  )
  const [sectorRows, setSectorRows] = useState(() => toRows(current.sectorWeights))
  const [countryRows, setCountryRows] = useState(() => toRows(current.countryWeights))
  const [tier, setTier] = useState<string>(() => current.wealthTier ?? '')

  const sectorLabel = (key: string) => t(`holdings.insight.sectorNames.${key}`, key)
  const countryLabel = (key: string) => translateCountryName(t, key, language)
  const sectorWeights = sector === DETAILED ? toWeights(sectorRows) : []
  const countryWeights = country === DETAILED ? toWeights(countryRows) : []
  const blocked =
    (sector === DETAILED && unusable(sectorRows)) ||
    (country === DETAILED && unusable(countryRows))

  function submit() {
    // Empty means "stop overriding this field" — the backend drops the row once every field is
    // null, so clearing a mistake restores the provider's own answer rather than freezing a blank.
    // An axis sends one key or its weights, and the weights only when a line carries a share.
    onSubmit({
      sectorKey: sector === '' || sector === DETAILED ? null : sector,
      countryKey: country === '' || country === DETAILED ? null : country,
      wealthTier: tier === '' ? null : (tier as WealthTier),
      ...(sectorWeights.length > 0 && { sectorWeights }),
      ...(countryWeights.length > 0 && { countryWeights }),
    })
  }

  const inferredSector = current.inferredSectorKey
  const inferredCountry = current.inferredCountryKey

  return (
    <>
      <div className="space-y-6">
        <div className="space-y-2">
          <Label htmlFor="classification-sector">
            {t('analysis.classification.sector')}
          </Label>
          <NativeSelect
            id="classification-sector"
            
            value={sector}
            onChange={(e) => {
              setSector(e.target.value)
              if (e.target.value === DETAILED && sectorRows.length === 0) {
                setSectorRows([{ key: SECTOR_KEYS[0], percent: '' }])
              }
            }}
          >
            <option value="">{t('analysis.classification.inherit')}</option>
            {SECTOR_KEYS.map((key) => (
              <option key={key} value={key}>
                {t(`holdings.insight.sectorNames.${key}`, key)}
              </option>
            ))}
            <option disabled>──────────</option>
            <option value={UNLISTED_SECTOR}>
              {t(`holdings.insight.sectorNames.${UNLISTED_SECTOR}`)}
            </option>
            <option value={DETAILED}>{t('analysis.classification.detailed')}</option>
          </NativeSelect>
          {sector === DETAILED && (
            <WeightsEditor
              axis={t('analysis.classification.sector')}
              rows={sectorRows}
              onChange={setSectorRows}
              keys={[...SECTOR_KEYS, UNLISTED_SECTOR]}
              labelOf={sectorLabel}
            />
          )}
          {/* Shown, never pre-selected: adopting a guess by default would turn it into a permanent
              hand-made override that stops tracking the provider. */}
          {sector !== DETAILED && inferredSector && (
            <p className="text-sm text-muted-foreground">
              {t('analysis.classification.inferred', {
                value: t(`holdings.insight.sectorNames.${inferredSector}`, inferredSector),
              })}
            </p>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="classification-country">
            {t('analysis.classification.country')}
          </Label>
          <NativeSelect
            id="classification-country"
            
            value={country}
            onChange={(e) => {
              setCountry(e.target.value)
              if (e.target.value === DETAILED && countryRows.length === 0) {
                setCountryRows([{ key: COUNTRY_KEYS[0], percent: '' }])
              }
            }}
          >
            <option value="">{t('analysis.classification.inherit')}</option>
            {COUNTRY_KEYS.map((key) => (
              <option key={key} value={key}>
                {translateCountryName(t, key, language)}
              </option>
            ))}
            <option disabled>──────────</option>
            <option value={UNLISTED_COUNTRY}>
              {t(`holdings.insight.countryNames.${UNLISTED_COUNTRY}`)}
            </option>
            <option value={DETAILED}>{t('analysis.classification.detailed')}</option>
          </NativeSelect>
          {country === DETAILED && (
            <WeightsEditor
              axis={t('analysis.classification.country')}
              rows={countryRows}
              onChange={setCountryRows}
              keys={[...COUNTRY_KEYS, UNLISTED_COUNTRY]}
              labelOf={countryLabel}
            />
          )}
          {country !== DETAILED && inferredCountry && (
            <p className="text-sm text-muted-foreground">
              {t('analysis.classification.inferred', {
                value: translateCountryName(t, inferredCountry, language),
              })}
            </p>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="classification-tier">{t('analysis.classification.tier')}</Label>
          <NativeSelect
            id="classification-tier"
            
            value={tier}
            onChange={(e) => setTier(e.target.value)}
          >
            <option value="">{t('analysis.classification.inherit')}</option>
            {TIER_KEYS.map((key) => (
              <option key={key} value={key}>
                {t(`analysis.tiers.${key}`, key)}
              </option>
            ))}
          </NativeSelect>
          <p className="text-sm text-muted-foreground">
            {t('analysis.classification.tierHint')}
          </p>
        </div>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button type="button" onClick={submit} disabled={saving || blocked}>
          {t('common.save')}
        </Button>
      </DialogFooter>
    </>
  )
}

export function HoldingClassificationModal({
  open,
  accountId,
  ticker,
  name,
  onClose,
}: {
  open: boolean
  accountId: number | null
  ticker: string | null
  name?: string | null
  onClose: () => void
}) {
  const { t } = useTranslation()
  const current = useHoldingClassification(accountId, ticker, open)
  // Deliberately here and not inside the form.
  //
  // Saving invalidates the whole ['analysis'] namespace, which includes the per-ticker query this
  // modal reads. The refetch returns the values just saved, the form's remount key changes, and
  // React unmounts it — and TanStack Query drops the callbacks passed to mutate() when the
  // component that called it is gone (mutationObserver checks hasListeners()). So `onSuccess:
  // onClose` never fired: the row was written and the dialog just sat there.
  //
  // This component survives that remount, so its observer is still listening when the mutation
  // resolves. The keyed remount stays, because docs/conventions/frontend.md forbids re-seeding
  // form state from an effect.
  const classify = useClassifyHolding()
  const handleClose = () => {
    classify.reset()
    onClose()
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && handleClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('analysis.classification.title')}</DialogTitle>
          <DialogDescription>
            {name ? `${name} · ${ticker}` : ticker}
          </DialogDescription>
        </DialogHeader>

        {current.isError && !current.data ? (
          <div className="space-y-4">
            <p role="alert" className="text-sm text-destructive">
              {extractErrorMessage(current.error, t('common.error'))}
            </p>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={handleClose}>
                {t('common.close')}
              </Button>
              <Button type="button" onClick={() => void current.refetch()}>
                {t('common.retry')}
              </Button>
            </DialogFooter>
          </div>
        ) : current.isPending || !current.data || accountId == null || !ticker ? (
          <div className="space-y-4">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : (
          <>
            {classify.error && (
              <p role="alert" className="text-sm text-destructive">
                {extractErrorMessage(classify.error, t('common.error'))}
              </p>
            )}
            <ClassificationForm
              // Remounts when the loaded classification changes, so the lazy initializers re-seed.
              key={JSON.stringify([
                current.data.ticker,
                current.data.sectorKey,
                current.data.countryKey,
                current.data.wealthTier,
                current.data.sectorWeights,
                current.data.countryWeights,
              ])}
              current={current.data}
              saving={classify.isPending}
              onSubmit={(body) =>
                classify.mutate({ accountId, ticker, body }, { onSuccess: handleClose })
              }
              onClose={handleClose}
            />
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
