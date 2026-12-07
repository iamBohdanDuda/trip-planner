import { z } from 'zod';
import { env } from '../config/env';
import { VerifiedLinkSchema } from '../schemas/trip';

const IataSchema = z.string().regex(/^[A-Z]{3}$/);
const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const CurrencySchema = z.string().length(3);

export const CabinClassSchema = z.enum(['economy', 'premium_economy', 'business', 'first']);

export const EphemeralTravelerSchema = z.object({
  givenName: z.string().min(1),
  familyName: z.string().min(1),
  email: z.string().email(),
  phoneNumber: z.string().min(3).optional(),
  bornOn: IsoDateSchema.optional(),
  passportNumber: z.string().min(3).optional(),
});

export const EphemeralGuestContactSchema = z.object({
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  email: z.string().email(),
  phoneNumber: z.string().min(3).optional(),
});

export const FlightSearchInputSchema = z
  .object({
    originIata: IataSchema,
    destIata: IataSchema,
    departDate: IsoDateSchema,
    returnDate: IsoDateSchema,
    adults: z.number().int().min(1).max(9),
    children: z.number().int().min(0).max(8).default(0),
    cabinClass: CabinClassSchema.default('economy'),
    currency: CurrencySchema.default('EUR'),
  })
  .refine((value) => value.returnDate >= value.departDate, {
    message: 'returnDate must not be before departDate',
    path: ['returnDate'],
  });

export const NormalizedFlightOfferSchema = z.object({
  offerId: z.string().min(1),
  airline: z.string(),
  flightNumber: z.string(),
  totalCents: z.number().int().nonnegative(),
  currency: CurrencySchema,
  stops: z.number().int().nonnegative(),
  durationMinutes: z.number().int().nonnegative(),
  departTime: z.string(),
  arriveTime: z.string(),
  expiresAt: z.string().optional(),
  verifiedLinks: z.array(VerifiedLinkSchema).default([]),
});

export const StaySearchInputSchema = z
  .object({
    city: z.string().min(2),
    countryCode: z.string().length(2).optional(),
    checkin: IsoDateSchema,
    checkout: IsoDateSchema,
    adults: z.number().int().min(1).max(9),
    children: z.number().int().min(0).max(8).default(0),
    currency: CurrencySchema.default('EUR'),
    hotelIds: z.array(z.string().min(1)).max(30).optional(),
  })
  .refine((value) => value.checkout > value.checkin, {
    message: 'checkout must be after checkin',
    path: ['checkout'],
  });

export const NormalizedStayOptionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string(),
  area: z.string().nullable().default(null),
  nightlyCents: z.number().int().nonnegative().nullable().default(null),
  totalCents: z.number().int().nonnegative(),
  currency: CurrencySchema,
  rating: z.number().nullable().default(null),
  distanceToCenterKm: z.number().nonnegative().nullable().default(null),
  cancellationPolicy: z.string().nullable().default(null),
  source: z.string(),
  verifiedLinks: z.array(VerifiedLinkSchema).default([]),
});

export const CarSearchInputSchema = z
  .object({
    pickupIata: IataSchema,
    pickupDate: IsoDateSchema,
    dropoffDate: IsoDateSchema,
    currency: CurrencySchema.default('EUR'),
    pickupLat: z.number().min(-90).max(90).optional(),
    pickupLon: z.number().min(-180).max(180).optional(),
  })
  .refine((value) => value.dropoffDate > value.pickupDate, {
    message: 'dropoffDate must be after pickupDate',
    path: ['dropoffDate'],
  });

export const NormalizedCarOptionSchema = z.object({
  optionId: z.string().min(1),
  agency: z.string(),
  pickupIata: IataSchema,
  priceBandCents: z
    .object({
      min: z.number().int().nonnegative(),
      max: z.number().int().nonnegative(),
    })
    .refine((band) => band.max >= band.min, 'price band max must be >= min'),
  currency: CurrencySchema,
  transmission: z.enum(['automatic', 'manual', 'any']).default('any'),
  verifiedLinks: z.array(VerifiedLinkSchema).default([]),
});

export type CabinClass = z.infer<typeof CabinClassSchema>;
export type EphemeralTraveler = z.infer<typeof EphemeralTravelerSchema>;
export type EphemeralGuestContact = z.infer<typeof EphemeralGuestContactSchema>;
export type FlightSearchInput = z.infer<typeof FlightSearchInputSchema>;
export type NormalizedFlightOffer = z.infer<typeof NormalizedFlightOfferSchema>;
export type StaySearchInput = z.infer<typeof StaySearchInputSchema>;
export type NormalizedStayOption = z.infer<typeof NormalizedStayOptionSchema>;
export type CarSearchInput = z.infer<typeof CarSearchInputSchema>;
export type NormalizedCarOption = z.infer<typeof NormalizedCarOptionSchema>;

/** Hard v1 lock: sandbox adapters refuse to exist outside sandbox mode. */
export const assertSandboxEnvironment = (): void => {
  if (!env.SANDBOX_ONLY) {
    throw new Error('Sandbox lock: SANDBOX_ONLY must be true for sandbox adapters');
  }
};

export interface FlightBookingAdapter {
  readonly mode: 'sandbox' | 'live';
  searchOffers(params: FlightSearchInput): Promise<NormalizedFlightOffer[]>;
  repriceOffer(offerId: string): Promise<{
    offerId: string;
    totalCents: number;
    currency: string;
    expiresAt: string;
  }>;
  createOrder(params: {
    offerId: string;
    idempotencyKey: string;
    passengers: EphemeralTraveler[];
  }): Promise<{
    orderId: string;
    bookingReference: string;
    totalCents: number;
    currency: string;
    isSandbox: boolean;
  }>;
}

export interface StayBookingAdapter {
  readonly mode: 'sandbox' | 'live';
  searchRates(params: StaySearchInput): Promise<NormalizedStayOption[]>;
  prebook(rateId: string): Promise<{
    prebookId: string;
    totalCents: number;
    currency: string;
    cancellationPolicy: string;
  }>;
  confirmBooking(params: {
    prebookId: string;
    idempotencyKey: string;
    guestContact: EphemeralGuestContact;
  }): Promise<{ bookingId: string; hotelConfirmationCode: string; isSandbox: boolean }>;
}

export interface CarRentalAdapter {
  readonly mode: 'deep_link_only' | 'partner_sandbox' | 'partner_live';
  searchOptions(params: CarSearchInput): Promise<NormalizedCarOption[]>;
}
