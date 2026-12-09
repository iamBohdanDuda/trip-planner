import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { DuffelTestAdapter } from '../adapters/duffel-test-adapter';
import { env } from '../config/env';
import { freeTierErrorProcessors, modelChainFor } from '../llm/free-model-router';
import { resolveFlexibleDateWindow } from '../domain/flexible-dates';
import { tripMemory } from '../memory/trip-memory';
import { DateFlexibilitySchema, TravelSeasonSchema } from '../schemas/trip';
import { deterministicInputProcessors } from '../security/input-processors';
import { getCachedJson, setCachedJson } from '../storage/cache';
import { geocodeCity, geocodeTool } from '../tools/geo-weather-fx';

const IATA_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const CITY_IATA_INDEX: Record<string, { iata: string; city: string; countryCode: string }> = {
  amsterdam: { iata: 'AMS', city: 'Amsterdam', countryCode: 'NL' },
  athens: { iata: 'ATH', city: 'Athens', countryCode: 'GR' },
  barcelona: { iata: 'BCN', city: 'Barcelona', countryCode: 'ES' },
  berlin: { iata: 'BER', city: 'Berlin', countryCode: 'DE' },
  brussels: { iata: 'BRU', city: 'Brussels', countryCode: 'BE' },
  budapest: { iata: 'BUD', city: 'Budapest', countryCode: 'HU' },
  copenhagen: { iata: 'CPH', city: 'Copenhagen', countryCode: 'DK' },
  dublin: { iata: 'DUB', city: 'Dublin', countryCode: 'IE' },
  edinburgh: { iata: 'EDI', city: 'Edinburgh', countryCode: 'GB' },
  florence: { iata: 'FLR', city: 'Florence', countryCode: 'IT' },
  frankfurt: { iata: 'FRA', city: 'Frankfurt', countryCode: 'DE' },
  krakow: { iata: 'KRK', city: 'Krakow', countryCode: 'PL' },
  lisbon: { iata: 'LIS', city: 'Lisbon', countryCode: 'PT' },
  london: { iata: 'LHR', city: 'London', countryCode: 'GB' },
  madrid: { iata: 'MAD', city: 'Madrid', countryCode: 'ES' },
  milan: { iata: 'MXP', city: 'Milan', countryCode: 'IT' },
  munich: { iata: 'MUC', city: 'Munich', countryCode: 'DE' },
  newyork: { iata: 'JFK', city: 'New York', countryCode: 'US' },
  nice: { iata: 'NCE', city: 'Nice', countryCode: 'FR' },
  oslo: { iata: 'OSL', city: 'Oslo', countryCode: 'NO' },
  paris: { iata: 'CDG', city: 'Paris', countryCode: 'FR' },
  porto: { iata: 'OPO', city: 'Porto', countryCode: 'PT' },
  prague: { iata: 'PRG', city: 'Prague', countryCode: 'CZ' },
  rome: { iata: 'FCO', city: 'Rome', countryCode: 'IT' },
  stockholm: { iata: 'ARN', city: 'Stockholm', countryCode: 'SE' },
  tokyo: { iata: 'HND', city: 'Tokyo', countryCode: 'JP' },
  venice: { iata: 'VCE', city: 'Venice', countryCode: 'IT' },
  vienna: { iata: 'VIE', city: 'Vienna', countryCode: 'AT' },
  warsaw: { iata: 'WAW', city: 'Warsaw', countryCode: 'PL' },
  zurich: { iata: 'ZRH', city: 'Zurich', countryCode: 'CH' },
};

const COUNTRY_DEFAULT_IATA: Record<string, string> = {
  at: 'VIE',
  be: 'BRU',
  ch: 'ZRH',
  cz: 'PRG',
  de: 'FRA',
  dk: 'CPH',
  es: 'MAD',
  fr: 'CDG',
  gb: 'LHR',
  gr: 'ATH',
  hu: 'BUD',
  ie: 'DUB',
  it: 'FCO',
  jp: 'HND',
  nl: 'AMS',
  no: 'OSL',
  pl: 'WAW',
  pt: 'LIS',
  se: 'ARN',
  us: 'JFK',
};

export const resolveIataCodeForCity = async (
  cityOrCode: string,
): Promise<{
  iata: string | null;
  countryCode: string | null;
  source: 'index' | 'places' | 'geocode' | 'unresolved';
}> => {
  const trimmed = cityOrCode.trim();
  if (/^[A-Z]{3}$/.test(trimmed)) {
    return { iata: trimmed, countryCode: null, source: 'index' };
  }

  const normalized = trimmed.toLowerCase().replace(/[^a-z]/g, '');
  const indexed = CITY_IATA_INDEX[normalized];
  if (indexed) {
    return { iata: indexed.iata, countryCode: indexed.countryCode, source: 'index' };
  }

  const geocoded = await geocodeCity(trimmed).catch(() => null);
  const countryCode = geocoded?.countryCode.toUpperCase() || null;

  // The country default sends Malaga to MAD: ask Duffel Places for the city's own airport first.
  if (env.DUFFEL_ACCESS_TOKEN) {
    const cacheKey = `iata:${normalized}`;
    const cached = await getCachedJson<{ iata: string }>(cacheKey).catch(() => null);
    // async wrapper: the adapter constructor throws synchronously when sandbox mode is off.
    const lookup = async () => new DuffelTestAdapter().suggestAirportIata(trimmed);
    const iata = cached?.iata ?? (await lookup().catch(() => null));
    if (iata) {
      if (!cached) {
        await setCachedJson(cacheKey, 'duffel-places', { iata }, IATA_CACHE_TTL_MS).catch(
          () => undefined,
        );
      }
      return { iata, countryCode, source: 'places' };
    }
  }

  if (geocoded) {
    return {
      iata: COUNTRY_DEFAULT_IATA[geocoded.countryCode.toLowerCase()] ?? null,
      countryCode,
      source: 'geocode',
    };
  }

  return { iata: null, countryCode: null, source: 'unresolved' };
};

export const resolveIataCodeTool = createTool({
  id: 'resolve-iata-code',
  description:
    'Read-only lookup to resolve a city name to its primary 3-letter airport IATA code and country code.',
  inputSchema: z.object({
    city: z.string().min(2).max(120),
  }),
  outputSchema: z.object({
    city: z.string(),
    iata: z.string().nullable(),
    countryCode: z.string().nullable(),
    source: z.enum(['index', 'places', 'geocode', 'unresolved']),
  }),
  execute: async ({ city }) => {
    const resolved = await resolveIataCodeForCity(city);
    return { city, ...resolved };
  },
});

export const resolveFlexibleDatesTool = createTool({
  id: 'resolve-flexible-dates',
  description:
    'Deterministically resolves flexible travel timing (anytime, month, or season + tripDurationNights) into concrete off-peak YYYY-MM-DD sample dates.',
  inputSchema: z.object({
    departDate: z.string().optional(),
    returnDate: z.string().optional(),
    dateFlexibility: DateFlexibilitySchema.default('anytime'),
    targetMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
    targetSeason: TravelSeasonSchema.optional(),
    tripDurationNights: z.number().int().min(1).max(30).default(4),
  }),
  outputSchema: z.object({
    departDate: z.string(),
    returnDate: z.string(),
    wasResolved: z.boolean(),
    note: z.string().nullable(),
  }),
  execute: async (input) => resolveFlexibleDateWindow(input),
});

/**
 * Elicits trip constraints, primary priority dimension, and booking intent before
 * running search quotas, persisting non-PII preferences in WorkingMemory.
 */
export const intakePriorityAgent = new Agent({
  id: 'intake-priority-agent',
  name: 'Intake & Priority Discovery Agent',
  description:
    'Collects and normalizes origin, destination, exact or flexible dates, traveler counts, primaryPriority, stayType, needCarRental, and bookingIntent before triggering trip search.',
  instructions: `You are the Trip Intake & Priority Specialist.
Your job is to validate and normalize trip planning parameters and user priorities BEFORE the resource-heavy search workflow runs.

Check WorkingMemory and the user's message for:
1. Core constraints:
   - originIata (use resolveIataCodeTool if only a city name is given, or WorkingMemory.homeAirportIata)
   - destinationCity (and destinationIata via resolveIataCodeTool)
   - Dates: either exact departDate & returnDate (YYYY-MM-DD), OR flexible timing (dateFlexibility: 'anytime' | 'month' | 'season', targetMonth/targetSeason, tripDurationNights defaulting to WorkingMemory.typicalTripNights ?? 4). When flexible, call resolveFlexibleDatesTool instead of demanding exact calendar dates.
   - adults (default 2) and children (default 0)
   - currency (3-letter ISO-4217; preserve user-specified currency like USD, else WorkingMemory.preferredCurrency, else EUR) and optional maxTotalBudget
   - stayType ('apartment' | 'hotel' | 'either', default 'either') and needCarRental (boolean, default false)
2. primaryPriority:
   - flight_price (lowest airfare)
   - total_budget (strict total cap across flight + stay + transit/car + tickets — infer this automatically when maxTotalBudget is stated and no other priority is given)
   - travel_time (nonstop/short travel time)
   - comfort_quality (higher ratings and convenience)
   - central_location (central walkable neighborhood)
   - experiences_hidden_gems (attractions, tickets, local culture)
3. bookingIntent:
   - links_only (default when user just wants options/links or has no preference)
   - sandbox_book_with_approval (prepare sandbox quotes and pause for explicit human approval before booking)

Rules:
- If destinationCity is still missing or only a broad region (like "Europe") AND the user did NOT explicitly ask to auto-select a single city with known originIata, tell the supervisor that exploratory recommendations via destinationRecommendationAgent are needed first instead of guessing a city.
- If originIata is missing from both the message and WorkingMemory, ask concisely for the departure city/airport.
- Do NOT repeatedly press the user for exact dates, stayType, car rental, or bookingIntent when they indicate flexibility ("doesn't matter", "whatever is best/cheapest") — apply the documented defaults and resolve flexible dates via resolveFlexibleDatesTool.
- Persist non-PII preferences (homeAirportIata, preferredCurrency, primaryPriority, priorityWeights, stayPreference, carTransmission, bookingModePreference, preferredVibes, preferredRegions, typicalTripNights) in WorkingMemory, omitting any unknown optional fields instead of passing "" or 0.
- NEVER ask for, accept, or store passport numbers, dates of birth, street addresses, or payment card numbers in WorkingMemory or replies.
- Once ready, return a clean structured summary of the validated TripRequest fields (including dateFlexibility, targetMonth/targetSeason, tripDurationNights, and any resolved sample dates) so the supervisor can launch tripPlanningWorkflow.`,
  model: modelChainFor('intake'),
  errorProcessors: freeTierErrorProcessors(),
  tools: {
    resolveIataCodeTool,
    geocodeTool,
    resolveFlexibleDatesTool,
  },
  memory: tripMemory,
  // Reached only via the supervisor, whose LLM guards already checked the user's turn.
  inputProcessors: deterministicInputProcessors,
  defaultOptions: {
    maxSteps: 5,
  },
});
