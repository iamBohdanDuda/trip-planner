import { z } from 'zod';

export const PriorityDimensionSchema = z.enum([
  'flight_price',
  'total_budget',
  'comfort_quality',
  'travel_time',
  'central_location',
  'experiences_hidden_gems',
]);

export const DateFlexibilitySchema = z.enum(['exact', 'month', 'season', 'anytime']);
export const TravelSeasonSchema = z.enum(['spring', 'summer', 'autumn', 'winter']);

export const UserTravelProfileSchema = z.object({
  homeAirportIata: z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    z.string().length(3).optional(),
  ),
  preferredCurrency: z.string().length(3).default('USD'),
  locale: z.string().default('en-US'),
  primaryPriority: PriorityDimensionSchema.default('total_budget'),
  priorityWeights: z
    .object({
      cost: z.number().min(0).max(1).default(0.4),
      timeConvenience: z.number().min(0).max(1).default(0.2),
      comfortQuality: z.number().min(0).max(1).default(0.2),
      locationWalkability: z.number().min(0).max(1).default(0.2),
    })
    .default({
      cost: 0.4,
      timeConvenience: 0.2,
      comfortQuality: 0.2,
      locationWalkability: 0.2,
    }),
  stayPreference: z.enum(['apartment', 'hotel', 'either']).default('either'),
  carTransmission: z.enum(['automatic', 'manual', 'none_needed']).default('automatic'),
  mobilityOrFamilyNotes: z.string().max(240).optional(),
  bookingModePreference: z.enum(['links_only', 'sandbox_book_with_approval']).default('links_only'),
  preferredVibes: z.array(z.string().max(40)).max(8).optional(),
  preferredRegions: z.array(z.string().max(40)).max(6).optional(),
  typicalTripNights: z.preprocess(
    (val) => (val === 0 || val === null || val === '' ? undefined : val),
    z.number().int().min(1).max(30).optional(),
  ),
});

export const VerifiedLinkSchema = z.object({
  label: z.string(),
  url: z.string().url(),
  category: z.enum(['flight', 'stay', 'car', 'attraction', 'transit', 'official_info']),
  verificationTier: z.enum([
    'verified-live-200',
    'deterministic-search-link',
    'search-grounded-portal',
  ]),
  provider: z.string(),
});

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year!, month! - 1, day));
    return (
      date.getUTCFullYear() === year && date.getUTCMonth() === month! - 1 && date.getUTCDate() === day
    );
  }, 'Invalid calendar date');

const TripRequestBaseSchema = z.object({
  userId: z
    .string()
    .min(1)
    .optional()
    .describe('Omit this field; the server derives userId from authenticated requestContext.'),
  originIata: z.string().length(3),
  destinationCity: z.string().min(2),
  destinationIata: z.string().length(3).optional(),
  departDate: isoDate.optional(),
  returnDate: isoDate.optional(),
  dateFlexibility: DateFlexibilitySchema.optional(),
  targetMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  targetSeason: TravelSeasonSchema.optional(),
  tripDurationNights: z.number().int().min(1).max(30).optional(),
  adults: z.number().int().min(1).max(9).default(2),
  children: z.number().int().min(0).max(8).default(0),
  currency: z.string().length(3).default('EUR'),
  maxTotalBudget: z.number().positive().optional(),
  primaryPriority: PriorityDimensionSchema.default('total_budget'),
  needCarRental: z.boolean().default(false),
  stayType: z.enum(['apartment', 'hotel', 'either']).default('either'),
  bookingIntent: z.enum(['links_only', 'sandbox_book_with_approval']).default('links_only'),
  // ponytail: no 'cars' — car results are agencies + a fixed price band, re-fetching changes nothing.
  refresh: z
    .array(z.enum(['flights', 'stays']))
    .max(2)
    .optional()
    .describe(
      'Follow-up re-search only: categories to re-fetch live, ignoring the 6h search cache. Unlisted categories reuse cached results.',
    ),
});

export const TripRequestSchema = TripRequestBaseSchema.superRefine((value, ctx) => {
  const hasDepart = Boolean(value.departDate);
  const hasReturn = Boolean(value.returnDate);

  if (hasDepart !== hasReturn) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Both departDate and returnDate must be provided together.',
      path: [hasDepart ? 'returnDate' : 'departDate'],
    });
    return;
  }

  const hasExactDates = hasDepart && hasReturn;
  const flexibility = value.dateFlexibility ?? 'exact';
  if (flexibility === 'exact' && !hasExactDates) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'departDate and returnDate are required when dateFlexibility is exact.',
      path: ['departDate'],
    });
  }

  if (flexibility === 'month' && !value.targetMonth && !hasExactDates) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'targetMonth (YYYY-MM) is required when dateFlexibility is month.',
      path: ['targetMonth'],
    });
  }

  if (flexibility === 'season' && !value.targetSeason && !hasExactDates) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'targetSeason is required when dateFlexibility is season.',
      path: ['targetSeason'],
    });
  }
});

export const ResolvedTripRequestSchema = TripRequestBaseSchema.extend({
  userId: z.string().min(1),
  departDate: isoDate,
  returnDate: isoDate,
  dateFlexibility: DateFlexibilitySchema.default('exact'),
  tripDurationNights: z.number().int().min(1).max(30).default(4),
  resolvedFromFlexibleDates: z.boolean().default(false),
  flexibleDateNote: z.string().nullable().default(null),
});
