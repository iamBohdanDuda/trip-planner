import { z } from 'zod';
import { DateFlexibilitySchema, TravelSeasonSchema } from '../schemas/trip';

const MS_PER_DAY = 86_400_000;
const MIN_MONTH_LEAD_DAYS = 21;
const DEFAULT_ANYTIME_LEAD_DAYS = 42;

export type DateFlexibility = z.infer<typeof DateFlexibilitySchema>;
export type TravelSeason = z.infer<typeof TravelSeasonSchema>;

export type ResolveFlexibleDatesInput = {
  departDate?: string;
  returnDate?: string;
  dateFlexibility?: DateFlexibility;
  targetMonth?: string;
  targetSeason?: TravelSeason;
  tripDurationNights?: number;
};

export type ResolvedDateWindow = {
  departDate: string;
  returnDate: string;
  wasResolved: boolean;
  note: string | null;
};

/**
 * Preferred shoulder-season months (1-indexed) ordered by off-peak value per season.
 */
const SEASON_SHOULDER_MONTHS: Record<TravelSeason, number[]> = {
  spring: [4, 5, 3],
  summer: [6, 9, 7, 8],
  autumn: [10, 9, 11],
  winter: [2, 1, 12],
};

const toIsoDate = (utcMs: number): string => new Date(utcMs).toISOString().slice(0, 10);

const parseIsoUtcMs = (iso: string): number => Date.parse(`${iso}T00:00:00Z`);

const utcTodayMs = (now: Date): number =>
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

const findTuesdayOnOrAfter = (startMs: number, maxMs?: number): number => {
  const weekday = new Date(startMs).getUTCDay();
  const offsetDays = (2 - weekday + 7) % 7;
  const tuesdayMs = startMs + offsetDays * MS_PER_DAY;
  if (maxMs !== undefined && tuesdayMs > maxMs) {
    return startMs;
  }
  return tuesdayMs;
};

const isPeakHolidayWindow = (utcMs: number): boolean => {
  const d = new Date(utcMs);
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  return (month === 11 && day >= 20) || (month === 0 && day <= 5);
};

const pickWindowInMonth = (
  year: number,
  month1Based: number,
  nights: number,
  todayMs: number,
): { departDate: string; returnDate: string } => {
  const monthStartMs = Date.UTC(year, month1Based - 1, 1);
  const nextMonthStartMs = Date.UTC(year, month1Based, 1);
  const lastDayMs = nextMonthStartMs - MS_PER_DAY;

  if (lastDayMs < todayMs) {
    throw new Error(`Target month ${year}-${String(month1Based).padStart(2, '0')} is in the past.`);
  }

  let earliestMs = Math.max(monthStartMs, todayMs + MIN_MONTH_LEAD_DAYS * MS_PER_DAY);
  if (earliestMs > lastDayMs) {
    earliestMs = Math.max(monthStartMs, todayMs);
  }

  // Prefer starting early enough that most of the stay stays inside the target month.
  const latestPreferredStartMs = Math.max(earliestMs, lastDayMs - Math.max(0, nights - 1) * MS_PER_DAY);
  const departMs = findTuesdayOnOrAfter(earliestMs, latestPreferredStartMs);
  const returnMs = departMs + nights * MS_PER_DAY;

  return {
    departDate: toIsoDate(departMs),
    returnDate: toIsoDate(returnMs),
  };
};

const pickUpcomingSeasonMonth = (
  season: TravelSeason,
  todayMs: number,
): { year: number; month: number } => {
  const nowDate = new Date(todayMs);
  const baseYear = nowDate.getUTCFullYear();
  const minReadyMs = todayMs + MIN_MONTH_LEAD_DAYS * MS_PER_DAY;
  const preferredOrder = SEASON_SHOULDER_MONTHS[season];

  const validCandidates: Array<{ year: number; month: number; monthIndex: number }> = [];
  for (const yearOffset of [0, 1, 2]) {
    const year = baseYear + yearOffset;
    for (const month of preferredOrder) {
      const lastDayMs = Date.UTC(year, month, 1) - MS_PER_DAY;
      if (lastDayMs >= minReadyMs) {
        validCandidates.push({ year, month, monthIndex: year * 12 + month });
      }
    }
  }

  const earliestMonthIndex = Math.min(...validCandidates.map((c) => c.monthIndex));
  const upcomingCluster = validCandidates.filter((c) => c.monthIndex <= earliestMonthIndex + 3);

  for (const preferredMonth of preferredOrder) {
    const match = upcomingCluster.find((c) => c.month === preferredMonth);
    if (match) return { year: match.year, month: match.month };
  }

  return validCandidates[0]!;
};

/**
 * Deterministically resolves flexible date preferences (`month`, `season`, `anytime`) into
 * concrete off-peak mid-week YYYY-MM-DD bounds so searches stay cacheable and transparent.
 */
export const resolveFlexibleDateWindow = (
  input: ResolveFlexibleDatesInput,
  now = new Date(),
): ResolvedDateWindow => {
  const nights = Math.min(30, Math.max(1, input.tripDurationNights ?? 4));

  if (input.departDate && input.returnDate) {
    if (input.returnDate < input.departDate) {
      throw new Error('returnDate must be on or after departDate.');
    }
    return {
      departDate: input.departDate,
      returnDate: input.returnDate,
      wasResolved: false,
      note: null,
    };
  }

  const flexibility = input.dateFlexibility ?? 'exact';
  const todayMs = utcTodayMs(now);

  if (flexibility === 'month' && input.targetMonth) {
    const [yearRaw, monthRaw] = input.targetMonth.split('-').map(Number);
    if (!yearRaw || !monthRaw || monthRaw < 1 || monthRaw > 12) {
      throw new Error(`Invalid targetMonth: ${input.targetMonth}`);
    }
    const resolved = pickWindowInMonth(yearRaw, monthRaw, nights, todayMs);
    return {
      ...resolved,
      wasResolved: true,
      note: `Flexible month (${input.targetMonth}) resolved to sample off-peak window ${resolved.departDate} to ${resolved.returnDate} (${nights} nights).`,
    };
  }

  if (flexibility === 'season' && input.targetSeason) {
    const { year, month } = pickUpcomingSeasonMonth(input.targetSeason, todayMs);
    const resolved = pickWindowInMonth(year, month, nights, todayMs);
    return {
      ...resolved,
      wasResolved: true,
      note: `Flexible ${input.targetSeason} dates resolved to sample shoulder-season window ${resolved.departDate} to ${resolved.returnDate} (${nights} nights).`,
    };
  }

  if (flexibility === 'anytime') {
    const baselineMs = todayMs + DEFAULT_ANYTIME_LEAD_DAYS * MS_PER_DAY;
    let departMs = findTuesdayOnOrAfter(baselineMs);
    if (isPeakHolidayWindow(departMs)) {
      const yearAfterPeak = new Date(departMs).getUTCMonth() === 11
        ? new Date(departMs).getUTCFullYear() + 1
        : new Date(departMs).getUTCFullYear();
      departMs = findTuesdayOnOrAfter(Date.UTC(yearAfterPeak, 0, 12));
    }
    const departDate = toIsoDate(departMs);
    const returnDate = toIsoDate(parseIsoUtcMs(departDate) + nights * MS_PER_DAY);
    return {
      departDate,
      returnDate,
      wasResolved: true,
      note: `Flexible dates resolved to sample off-peak mid-week window ${departDate} to ${returnDate} (${nights} nights).`,
    };
  }

  throw new Error('Exact departDate and returnDate are required unless dateFlexibility is flexible.');
};
