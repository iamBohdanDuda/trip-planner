import type { VerifiedLink } from '../links/link-verifier';
import { carSearchTool } from '../tools/car-search';
import {
  CarSearchInputSchema,
  type CarRentalAdapter,
  type CarSearchInput,
  type NormalizedCarOption,
} from './booking-types';

const MS_PER_DAY = 86_400_000;
/** Rough EUR-equivalent daily band; a handoff estimate, never a quote. */
const DAILY_BAND_CENTS = { min: 2_800, max: 7_200 };

type CarSearchResult = {
  agencies?: Array<{ name: string }>;
  verifiedLinks?: VerifiedLink[];
};

const rentalDays = (pickupDate: string, dropoffDate: string): number => {
  const days = Math.round((Date.parse(dropoffDate) - Date.parse(pickupDate)) / MS_PER_DAY);
  return Math.max(1, days);
};

export class DeepLinkCarRentalAdapter implements CarRentalAdapter {
  readonly mode = 'deep_link_only' as const;

  async searchOptions(input: CarSearchInput): Promise<NormalizedCarOption[]> {
    const params = CarSearchInputSchema.parse(input);
    const days = rentalDays(params.pickupDate, params.dropoffDate);
    const priceBandCents = {
      min: days * DAILY_BAND_CENTS.min,
      max: days * DAILY_BAND_CENTS.max,
    };

    const result = (await carSearchTool.execute!({
      pickupIata: params.pickupIata,
      pickupDate: params.pickupDate,
      dropoffDate: params.dropoffDate,
      ...(params.pickupLat === undefined ? {} : { pickupLat: params.pickupLat }),
      ...(params.pickupLon === undefined ? {} : { pickupLon: params.pickupLon }),
    })) as CarSearchResult | undefined;

    const verifiedLinks = result?.verifiedLinks ?? [];
    const agencies = result?.agencies ?? [];
    // shortcut: the band is EUR-only; Pareto converts it with cached FX rates.
    // Upgrade to per-currency supplier quotes when a partner API is added.
    const priceBandCurrency = 'EUR';

    if (agencies.length === 0) {
      return [
        {
          optionId: 'deep-link-handoff',
          agency: 'Local rental agencies',
          pickupIata: params.pickupIata,
          priceBandCents,
          currency: priceBandCurrency,
          transmission: 'any',
          verifiedLinks,
        },
      ];
    }

    return agencies.map((agency, index) => ({
      optionId: `geoapify-agency-${index}`,
      agency: agency.name,
      pickupIata: params.pickupIata,
      priceBandCents,
      currency: priceBandCurrency,
      transmission: 'any' as const,
      verifiedLinks,
    }));
  }
}
