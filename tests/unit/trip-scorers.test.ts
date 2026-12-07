import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ParetoPackageSchema } from '../../src/mastra/schemas/booking';
import type { z } from 'zod';

type ParetoPackage = z.infer<typeof ParetoPackageSchema>;

let linkGroundingScorer: (typeof import('../../src/mastra/evals/trip-scorers'))['linkGroundingScorer'];
let budgetMathScorer: (typeof import('../../src/mastra/evals/trip-scorers'))['budgetMathScorer'];
let priorityAlignmentScorer: (typeof import('../../src/mastra/evals/trip-scorers'))['priorityAlignmentScorer'];
let VerifiedUrlRegistry: (typeof import('../../src/mastra/links/link-verifier'))['VerifiedUrlRegistry'];

beforeAll(async () => {
  vi.stubEnv('MASTRA_JWT_SECRET', 'a'.repeat(32));
  vi.stubEnv('AUDIT_LOG_SALT', 'b'.repeat(32));
  vi.stubEnv('SANDBOX_ONLY', 'true');
  vi.stubEnv('ENABLE_LIVE_BOOKINGS', 'false');
  vi.stubEnv('TURSO_DATABASE_URL', ':memory:');
  vi.stubEnv('TURSO_AUTH_TOKEN', 'test-token');

  ({ linkGroundingScorer, budgetMathScorer, priorityAlignmentScorer } = await import(
    '../../src/mastra/evals/trip-scorers'
  ));
  ({ VerifiedUrlRegistry } = await import('../../src/mastra/links/link-verifier'));
});

const makePackages = (): ParetoPackage[] => [
  {
    id: 'package_a',
    label: 'priority_champion',
    itemizedCosts: [
      { label: 'Flight', amountCents: 18_000 },
      { label: 'Stay', amountCents: 42_000 },
      { label: 'Local transit/tax buffer', amountCents: 4_000 },
    ],
    totalCents: 64_000,
    currency: 'EUR',
    score: 0.92,
    verifiedLinks: [
      {
        label: 'Google Flights',
        url: 'https://www.google.com/travel/flights?q=WAW+LIS',
        category: 'flight',
        verificationTier: 'deterministic-search-link',
        provider: 'Google Flights',
      },
    ],
  },
  {
    id: 'package_b',
    label: 'balanced_value',
    itemizedCosts: [
      { label: 'Flight', amountCents: 24_000 },
      { label: 'Stay', amountCents: 46_000 },
      { label: 'Local transit/tax buffer', amountCents: 4_000 },
    ],
    totalCents: 74_000,
    currency: 'EUR',
    score: 0.85,
    verifiedLinks: [
      {
        label: 'Booking.com',
        url: 'https://www.booking.com/searchresults.html?ss=Lisbon',
        category: 'stay',
        verificationTier: 'deterministic-search-link',
        provider: 'Booking.com',
      },
    ],
  },
  {
    id: 'package_c',
    label: 'low_friction_comfort',
    itemizedCosts: [
      { label: 'Flight', amountCents: 32_000 },
      { label: 'Stay', amountCents: 58_000 },
      { label: 'Local transit/tax buffer', amountCents: 4_000 },
    ],
    totalCents: 94_000,
    currency: 'EUR',
    score: 0.78,
    verifiedLinks: [],
  },
];

describe('Phase 6 createScorer evaluators', () => {
  it('linkGroundingScorer scores 1.0 when all URLs exist in verifiedUrlRegistry', async () => {
    const registry = new VerifiedUrlRegistry().addAll([
      {
        label: 'Flights',
        url: 'https://www.google.com/travel/flights?q=WAW+LIS',
        category: 'flight',
        verificationTier: 'deterministic-search-link',
        provider: 'Google Flights',
      },
      {
        label: 'Stays',
        url: 'https://www.booking.com/searchresults.html?ss=Lisbon',
        category: 'stay',
        verificationTier: 'deterministic-search-link',
        provider: 'Booking.com',
      },
    ]);

    const markdownRes = await linkGroundingScorer.run({
      output:
        'Book [Flights](https://www.google.com/travel/flights?q=WAW+LIS) and [Stay](https://www.booking.com/searchresults.html?ss=Lisbon).',
      groundTruth: { verifiedUrlRegistry: registry },
    });
    expect(markdownRes.score).toBe(1);

    const agentMsg: MastraDBMessage[] = [
      {
        id: 'm1',
        role: 'assistant',
        createdAt: new Date(0),
        content: {
          format: 2,
          parts: [
            {
              type: 'text',
              text: 'Grounded [Flights](https://www.google.com/travel/flights?q=WAW+LIS) and ungrounded [Fake](https://phish.invalid/book).',
            },
          ],
        },
      },
    ];

    const partialRes = await linkGroundingScorer.run({
      output: agentMsg,
      groundTruth: { verifiedUrls: ['https://www.google.com/travel/flights?q=WAW+LIS'] },
    });
    expect(partialRes.score).toBe(0.5);
    expect(partialRes.reason).toContain('https://phish.invalid/book');

    const emptyRes = await linkGroundingScorer.run({
      output: 'No links emitted.',
      groundTruth: { verifiedUrls: [] },
    });
    expect(emptyRes.score).toBe(1);
  });

  it('budgetMathScorer reconciles itemized costs and FX conversions within <= 2% tolerance', async () => {
    const packages = makePackages();
    const passRes = await budgetMathScorer.run({
      output: { packages },
      groundTruth: {
        currency: 'EUR',
        fxRates: { USD: 0.9 },
        sourceItemsByPackageId: {
          package_a: {
            items: [
              { amountCents: 20_000, currency: 'USD' }, // 18,000 EUR
              { amountCents: 42_000, currency: 'EUR' },
            ],
            transitTaxBufferCents: 4_000,
          },
        },
      },
    });
    expect(passRes.score).toBe(1);

    const badPackages = makePackages();
    badPackages[0] = {
      ...badPackages[0]!,
      totalCents: 99_999, // >> 2% drift from 64_000 itemized sum
    };
    const failRes = await budgetMathScorer.run({
      output: { packages: badPackages },
      groundTruth: { currency: 'EUR' },
    });
    expect(failRes.score).toBeCloseTo(2 / 3, 3);
    expect(failRes.reason).toContain('package_a');
  });

  it('priorityAlignmentScorer verifies package_a outperforms package_b and package_c on primaryPriority', async () => {
    const packages = makePackages();

    const flightRes = await priorityAlignmentScorer.run({
      input: { primaryPriority: 'flight_price' },
      output: { packages },
    });
    expect(flightRes.score).toBe(1);

    const budgetRes = await priorityAlignmentScorer.run({
      input: { primaryPriority: 'total_budget' },
      output: { packages },
    });
    expect(budgetRes.score).toBe(1);

    const centralRes = await priorityAlignmentScorer.run({
      input: { primaryPriority: 'central_location' },
      output: { packages },
      groundTruth: {
        primaryPriority: 'central_location',
        packageMetrics: {
          package_a: { distanceToCenterKm: 0.4 },
          package_b: { distanceToCenterKm: 1.5 },
          package_c: { distanceToCenterKm: 2.8 },
        },
      },
    });
    expect(centralRes.score).toBe(1);

    const misaligned = makePackages();
    misaligned[0] = {
      ...misaligned[0]!,
      itemizedCosts: [
        { label: 'Flight', amountCents: 40_000 }, // worse than B (24k) and C (32k)
        { label: 'Stay', amountCents: 20_000 },
      ],
      totalCents: 60_000,
    };
    const failFlightRes = await priorityAlignmentScorer.run({
      input: { primaryPriority: 'flight_price' },
      output: { packages: misaligned },
    });
    expect(failFlightRes.score).toBe(0);
  });
});
