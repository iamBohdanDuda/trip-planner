import { z } from 'zod';

export const PriorityDimensionSchema = z.enum([
  'flight_price',
  'total_budget',
  'comfort_quality',
  'travel_time',
  'central_location',
  'experiences_hidden_gems',
]);

export const UserTravelProfileSchema = z.object({
  homeAirportIata: z.string().length(3).optional(),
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

export const TripRequestSchema = z.object({
  userId: z.string().min(1),
  originIata: z.string().length(3),
  destinationCity: z.string().min(2),
  destinationIata: z.string().length(3).optional(),
  departDate: isoDate,
  returnDate: isoDate,
  adults: z.number().int().min(1).max(9).default(2),
  children: z.number().int().min(0).max(8).default(0),
  currency: z.string().length(3).default('EUR'),
  maxTotalBudget: z.number().positive().optional(),
  primaryPriority: PriorityDimensionSchema,
  needCarRental: z.boolean().default(false),
  stayType: z.enum(['apartment', 'hotel', 'either']).default('either'),
  bookingIntent: z.enum(['links_only', 'sandbox_book_with_approval']).default('links_only'),
});
