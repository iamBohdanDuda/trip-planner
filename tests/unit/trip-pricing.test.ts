import { describe, expect, it } from 'vitest';
import { buildCandidateBundles, priceDriftRatio } from '../../src/mastra/domain/trip-pricing';

type Params = Parameters<typeof buildCandidateBundles>[0];

const request = {
  adults: 2,
  children: 0,
  currency: 'JPY',
  stayType: 'hotel',
  destinationCity: 'Tokyo',
  needCarRental: false,
} as unknown as Params['request'];

describe('trip pricing', () => {
  it('scales EUR-calibrated fallback estimates into the trip currency', () => {
    const { candidates, metaByCandidateId } = buildCandidateBundles({
      request,
      flights: [],
      stays: [],
      cars: [],
      extraction: { ticketPrice: null, currency: null },
      nights: 3,
      eurRate: 160,
    });

    const budget = candidates.find((c) => c.id === 'candidate-budget')!;
    expect(budget.flight?.totalCents).toBe(18_000 * 160 * 2); // not 180 JPY for two flights
    expect(budget.flight?.currency).toBe('JPY');
    expect(budget.stay?.totalCents).toBe(8_500 * 160 * 3);
    expect(budget.transitTaxBufferCents).toBe(3 * 400 * 160 * 2);
    expect(metaByCandidateId['candidate-budget']).toEqual({ flightOfferId: null, stayOptionId: null });
  });

  it('measures drift relative to the quoted total', () => {
    expect(priceDriftRatio(10_600, 10_000)).toBeCloseTo(0.06);
    expect(priceDriftRatio(9_500, 10_000)).toBeCloseTo(0.05);
    expect(priceDriftRatio(500, 0)).toBe(0);
  });
});
