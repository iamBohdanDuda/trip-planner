import { z } from 'zod';
import { VerifiedLinkSchema } from './trip';

export const HitlResumeSchema = z.object({
  decision: z.enum(['approve', 'decline']),
  selectedPackageId: z.enum(['package_a', 'package_b', 'package_c']).optional(),
  bookFlights: z.boolean().default(false),
  bookStay: z.boolean().default(false),
  maxApprovedCents: z.number().int().nonnegative(),
  confirmationNonce: z.string().min(16),
  ephemeralTravelerContact: z
    .object({
      fullName: z.string().min(2),
      email: z.string().email(),
    })
    .optional(),
});

export const ParetoPackageSchema = z.object({
  id: z.enum(['package_a', 'package_b', 'package_c']),
  label: z.enum(['priority_champion', 'balanced_value', 'low_friction_comfort']),
  itemizedCosts: z.array(
    z.object({
      label: z.string().min(1),
      amountCents: z.number().int().nonnegative(),
    }),
  ),
  totalCents: z.number().int().nonnegative(),
  currency: z.string().length(3),
  score: z.number().finite(),
  withinBudget: z.boolean().optional(),
  budgetDeltaCents: z.number().int().optional(),
  verifiedLinks: z.array(VerifiedLinkSchema).default([]),
});

export const BudgetSummarySchema = z.object({
  maxTotalBudgetCents: z.number().int().positive(),
  currency: z.string().length(3),
  lowestPackageTotalCents: z.number().int().nonnegative(),
  exceedsMaxBudget: z.boolean(),
  budgetGapCents: z.number().int(),
});

export const BookingQuoteRecordSchema = z.object({
  quoteId: z.string().min(1),
  runId: z.string().min(1),
  ownerUserId: z.string().min(1),
  itemType: z.enum(['flight', 'stay', 'car_handoff', 'bundle']),
  provider: z.enum(['duffel_test', 'liteapi_sandbox', 'deep_link']),
  quotedTotalCents: z.number().int().nonnegative(),
  currency: z.string().length(3),
  confirmationNonce: z.string().min(16),
  idempotencyKey: z.string().min(1),
  status: z.enum(['pending_hitl', 'confirmed', 'bailed', 'expired']),
  expiresAtMs: z.number().int().nonnegative(),
});
