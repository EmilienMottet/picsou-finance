import '@testing-library/jest-dom/vitest'
import { chooseSelectOption, getSelectOptionValues } from '@/test/radix-select'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { HoldingClassificationModal } from './HoldingClassificationModal'

/**
 * Guards the contract the user sees: saving a classification closes the dialog.
 *
 * <p>The bug it followed was subtler than a missing onClose. useClassifyHolding invalidates the
 * whole ['analysis'] namespace, which includes the per-ticker query this modal reads; the refetch
 * returns the values just saved, the form's remount key changes, React unmounts it, and TanStack
 * Query then skips the callbacks passed to mutate() because the component that called it is gone.
 * The fix was to own the mutation in the component that survives that remount.
 *
 * <p><strong>Honest limit:</strong> this test does not reproduce that race. Checked by reverting
 * the fix — it still passes, because the refetch resolves after the mutation's success dispatch
 * under jsdom, so the form is never unmounted at the moment that matters. It pins the outcome,
 * not the mechanism. The mechanism is held by where useClassifyHolding is called, which is why
 * that placement carries a comment rather than relying on this file to defend it.
 */
const view = {
  ticker: 'AAPL',
  wealthTier: null,
  sectorKey: null,
  countryKey: null,
  inferredSectorKey: 'technology',
  inferredCountryKey: 'US',
  profileLooked: true,
}

// The API layer is mocked, not the hooks: the real hooks are what invalidate ['analysis'] and
// trigger the refetch that remounts the form. Mocking them away would remove the very mechanism
// this test exists to pin.
const holdingClassification = vi.fn()
const classifyHolding = vi.fn()
vi.mock('@/features/analysis/api', () => ({
  analysisApi: {
    holdingClassification: (...args: unknown[]) => holdingClassification(...args),
    classifyHolding: (...args: unknown[]) => classifyHolding(...args),
  },
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { resolvedLanguage: 'fr', language: 'fr' },
  }),
}))

function renderModal(onClose: () => void) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <HoldingClassificationModal
        open
        accountId={3}
        ticker="AAPL"
        name="Apple Inc."
        onClose={onClose}
      />
    </QueryClientProvider>,
  )
}

describe('HoldingClassificationModal', () => {
  beforeEach(() => {
    holdingClassification.mockReset()
    classifyHolding.mockReset()
  })

  it('closes once the classification is saved', async () => {
    // The save changes what the per-ticker query returns, so the refetch and the remount do
    // happen -- just not in the order that used to swallow onClose. See the note above.
    holdingClassification
      .mockResolvedValueOnce(view)
      .mockResolvedValue({ ...view, sectorKey: 'healthcare' })
    classifyHolding.mockResolvedValue({ ...view, sectorKey: 'healthcare' })

    const onClose = vi.fn()
    renderModal(onClose)

    await screen.findByText('common.save')
    chooseSelectOption(screen.getByLabelText('analysis.classification.sector'), 'healthcare')
    fireEvent.click(screen.getByText('common.save'))

    await waitFor(() => expect(classifyHolding).toHaveBeenCalled())
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('sends the chosen values and treats an untouched field as no override', async () => {
    holdingClassification.mockResolvedValue(view)
    classifyHolding.mockResolvedValue(view)

    renderModal(vi.fn())

    await screen.findByText('common.save')
    chooseSelectOption(screen.getByLabelText('analysis.classification.sector'), 'healthcare')
    fireEvent.click(screen.getByText('common.save'))

    // The inferred sector is shown but never pre-selected, so leaving country alone must send
    // null rather than adopting the provider's guess as a permanent override.
    await waitFor(() =>
      expect(classifyHolding).toHaveBeenCalledWith(3, 'AAPL', {
        sectorKey: 'healthcare',
        countryKey: null,
        wealthTier: null,
      }),
    )
  })

  it('sends a detailed breakdown as weights, without the lines left empty', async () => {
    holdingClassification.mockResolvedValue(view)
    classifyHolding.mockResolvedValue(view)

    renderModal(vi.fn())

    await screen.findByText('common.save')
    chooseSelectOption(screen.getByLabelText('analysis.classification.sector'), '__detailed__')
    // The first line is there, on the first key, and a key is offered once.
    fireEvent.change(screen.getByLabelText('analysis.classification.weightPercent'), {
      target: { value: '25,5' },
    })
    fireEvent.click(screen.getByText('analysis.classification.addWeight'))
    const keys = screen.getAllByLabelText('analysis.classification.weightKey')
    expect(getSelectOptionValues(keys[1])).not.toContain('technology')
    chooseSelectOption(keys[1], 'industrials')
    fireEvent.change(screen.getAllByLabelText('analysis.classification.weightPercent')[1], {
      target: { value: '19' },
    })
    fireEvent.click(screen.getByText('analysis.classification.addWeight'))
    // What the lines leave is shown as the tail the breakdown will count.
    expect(screen.getByText('holdings.insight.others')).toBeInTheDocument()
    fireEvent.click(screen.getByText('common.save'))

    await waitFor(() =>
      expect(classifyHolding).toHaveBeenCalledWith(3, 'AAPL', {
        sectorKey: null,
        countryKey: null,
        wealthTier: null,
        sectorWeights: [
          { key: 'technology', percent: 25.5 },
          { key: 'industrials', percent: 19 },
        ],
      }),
    )
  })

  it('opens on the saved weights and refuses a total above 100', async () => {
    holdingClassification.mockResolvedValue({
      ...view,
      countryWeights: [
        { key: 'US', percent: 60 },
        { key: 'FR', percent: 40 },
      ],
    })

    renderModal(vi.fn())

    await screen.findByText('common.save')
    const shares = screen.getAllByLabelText('analysis.classification.weightPercent')
    expect(shares.map((input) => (input as HTMLInputElement).value)).toEqual(['60', '40'])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('holdings.insight.others')).not.toBeInTheDocument()

    fireEvent.change(shares[1], { target: { value: '40.001' } })
    expect(screen.getByRole('alert')).toHaveTextContent('analysis.classification.weightsOver')
    expect(screen.getByText('common.save').closest('button')).toBeDisabled()

    // Removing a line brings the total back under 100: the save is offered again.
    fireEvent.click(screen.getAllByLabelText('analysis.classification.removeWeight')[1])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('common.save').closest('button')).toBeEnabled()
  })

  it('never saves lines that are not a composition, and a single key takes the axis back', async () => {
    holdingClassification.mockResolvedValue({
      ...view,
      sectorWeights: [{ key: 'technology', percent: 100 }],
    })
    classifyHolding.mockResolvedValue(view)

    renderModal(vi.fn())

    await screen.findByText('common.save')
    const save = () => screen.getByText('common.save').closest('button')
    const share = () => screen.getByLabelText('analysis.classification.weightPercent')
    // Saving an empty breakdown, or a share that is not one, would clear the sector in silence.
    fireEvent.change(share(), { target: { value: '' } })
    expect(save()).toBeDisabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    // A line that holds something else than a share says why, as the API would refuse it.
    for (const typed of ['-5', '0', '12,3456']) {
      fireEvent.change(share(), { target: { value: typed } })
      expect(save()).toBeDisabled()
      expect(share()).toHaveAttribute('aria-invalid', 'true')
      expect(screen.getByRole('alert')).toHaveTextContent('analysis.classification.weightFlawed')
    }
    fireEvent.change(share(), { target: { value: '12,345' } })
    expect(share()).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(save()).toBeEnabled()
    fireEvent.click(screen.getByLabelText('analysis.classification.removeWeight'))
    expect(save()).toBeDisabled()

    chooseSelectOption(screen.getByLabelText('analysis.classification.sector'), 'healthcare')
    fireEvent.click(screen.getByText('common.save'))
    await waitFor(() =>
      expect(classifyHolding).toHaveBeenCalledWith(3, 'AAPL', {
        sectorKey: 'healthcare',
        countryKey: null,
        wealthTier: null,
      }),
    )
  })

  it('shows a retryable error state when loading fails and displays save errors', async () => {
    holdingClassification.mockRejectedValueOnce(new Error('Network down'))
    renderModal(vi.fn())

    expect(await screen.findByRole('alert')).toHaveTextContent('Network down')

    holdingClassification.mockResolvedValueOnce(view)
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    await screen.findByText('common.save')

    classifyHolding.mockRejectedValueOnce(new Error('Save failed'))
    fireEvent.click(screen.getByText('common.save'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Save failed')
  })
})
