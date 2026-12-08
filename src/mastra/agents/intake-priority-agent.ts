import { Agent, type ModelWithRetries } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { getCooledDownProviders, selectFreeModelChain } from '../llm/free-model-router';
import { tripMemory } from '../memory/trip-memory';
import { tripInputProcessors } from '../security/input-processors';
import { geocodeCity, geocodeTool } from '../tools/geo-weather-fx';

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
): Promise<{ iata: string | null; countryCode: string | null; source: 'index' | 'geocode' | 'unresolved' }> => {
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
  if (geocoded) {
    const fallbackIata = COUNTRY_DEFAULT_IATA[geocoded.countryCode.toLowerCase()] ?? null;
    return {
      iata: fallbackIata,
      countryCode: geocoded.countryCode.toUpperCase() || null,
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
    source: z.enum(['index', 'geocode', 'unresolved']),
  }),
  execute: async ({ city }) => {
    const resolved = await resolveIataCodeForCity(city);
    return { city, ...resolved };
  },
});

const resolveIntakeModel = async ({
  requestContext,
}: {
  requestContext?: RequestContext;
}): Promise<ModelWithRetries[]> => {
  const cached = requestContext?.get('cooledDownProviders' as never) as Set<string> | undefined;
  const cooledDown = cached ?? (await getCooledDownProviders().catch(() => new Set<string>()));
  return selectFreeModelChain('intake', cooledDown);
};

/**
 * Elicits trip constraints, primary priority dimension, and booking intent before
 * running search quotas, persisting non-PII preferences in WorkingMemory.
 */
export const intakePriorityAgent = new Agent({
  id: 'intake-priority-agent',
  name: 'Intake & Priority Discovery Agent',
  description:
    'Collects origin, destination, dates, traveler counts, primaryPriority, stayType, needCarRental, and bookingIntent (links_only vs sandbox_book_with_approval) before triggering trip search.',
  instructions: `You are the Trip Intake & Priority Specialist.
Your job is to verify all required trip planning fields and user priorities BEFORE any search workflow runs.

Check WorkingMemory and the user's message for:
1. Core constraints:
   - originIata (use resolveIataCodeTool if only a city name is given)
   - destinationCity (and destinationIata if available)
   - departDate & returnDate (YYYY-MM-DD)
   - adults (default 2) and children (default 0)
   - currency (3-letter ISO-4217, default EUR) and optional maxTotalBudget
   - stayType ('apartment' | 'hotel' | 'either') and needCarRental (boolean)
2. primaryPriority (MUST be confirmed if unclear):
   - flight_price (lowest airfare)
   - total_budget (strict total cap across flight + stay + transit/car + tickets)
   - travel_time (nonstop/short travel time)
   - comfort_quality (higher ratings and convenience)
   - central_location (central walkable neighborhood)
   - experiences_hidden_gems (attractions, tickets, local culture)
3. bookingIntent (MUST be confirmed if unclear):
   - links_only: return 3 packages + verified working booking links for self-checkout
   - sandbox_book_with_approval: prepare sandbox quotes and pause for explicit human approval before booking

Rules:
- If any required constraint, primaryPriority, or bookingIntent is missing or ambiguous, ask concise, high-signal questions instead of guessing.
- Persist non-PII preferences (homeAirportIata, preferredCurrency, primaryPriority, priorityWeights, stayPreference, carTransmission, bookingModePreference) in WorkingMemory.
- NEVER ask for, accept, or store passport numbers, dates of birth, street addresses, or payment card numbers in WorkingMemory or replies.
- Once all required fields are complete, return a clean structured summary of the validated TripRequest fields so the supervisor can launch tripPlanningWorkflow.`,
  model: resolveIntakeModel,
  tools: {
    resolveIataCodeTool,
    geocodeTool,
  },
  memory: tripMemory,
  inputProcessors: tripInputProcessors,
  defaultOptions: {
    maxSteps: 4,
  },
});
