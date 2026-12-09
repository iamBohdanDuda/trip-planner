import { env } from '../config/env';
import {
  assertSandboxEnvironment,
  type EphemeralTraveler,
  type FlightBookingAdapter,
  type FlightSearchInput,
  type NormalizedFlightOffer,
} from './booking-types';

const FETCH_TIMEOUT_MS = 6_500;
const DUFFEL_VERSION = 'v2';

type DuffelSegment = {
  marketing_carrier?: { name?: string; iata_code?: string };
  marketing_carrier_flight_number?: string;
  departing_at?: string;
  arriving_at?: string;
};

type DuffelSlice = {
  duration?: string;
  segments?: DuffelSegment[];
};

type DuffelOffer = {
  id?: string;
  total_amount?: string;
  total_currency?: string;
  expires_at?: string;
  slices?: DuffelSlice[];
};

type DuffelOfferListResponse = { data?: { offers?: DuffelOffer[] } };
type DuffelPlacesResponse = { data?: Array<{ type?: string; iata_code?: string | null }> };
type DuffelOfferResponse = { data?: DuffelOffer };
type DuffelOrderResponse = {
  data?: {
    id?: string;
    booking_reference?: string;
    total_amount?: string;
    total_currency?: string;
  };
};

export type DuffelTestAdapterOptions = {
  accessToken?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
};

const toCents = (value: unknown): number => {
  const amount = Number(value);
  if (!Number.isFinite(amount)) throw new Error('Duffel returned a non-numeric amount');
  return Math.round(amount * 100);
};

const isoDurationToMinutes = (value: string | undefined): number => {
  if (!value) return 0;
  const match = value.match(/^PT(?:(\d+)H)?(?:(\d+)M)?/);
  return Number(match?.[1] ?? 0) * 60 + Number(match?.[2] ?? 0);
};

const toFlightOffer = (offer: DuffelOffer): NormalizedFlightOffer | null => {
  const slice = offer.slices?.[0];
  const first = slice?.segments?.[0];
  const last = slice?.segments?.[slice.segments.length - 1];
  if (!offer.id || !first || offer.total_currency === undefined) return null;

  return {
    offerId: offer.id,
    airline: first.marketing_carrier?.name ?? 'Unknown',
    flightNumber: `${first.marketing_carrier?.iata_code ?? ''}${first.marketing_carrier_flight_number ?? ''}`,
    totalCents: toCents(offer.total_amount),
    currency: offer.total_currency,
    stops: Math.max(0, (slice?.segments?.length ?? 1) - 1),
    durationMinutes: isoDurationToMinutes(slice?.duration),
    departTime: first.departing_at ?? '',
    arriveTime: last?.arriving_at ?? '',
    ...(offer.expires_at ? { expiresAt: offer.expires_at } : {}),
    verifiedLinks: [],
  };
};

export class DuffelTestAdapter implements FlightBookingAdapter {
  readonly mode = 'sandbox' as const;

  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: DuffelTestAdapterOptions = {}) {
    assertSandboxEnvironment();
    this.baseUrl = options.baseUrl ?? 'https://api.duffel.com';
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private get accessToken(): string {
    const token = this.options.accessToken ?? env.DUFFEL_ACCESS_TOKEN;
    if (!token) throw new Error('DUFFEL_ACCESS_TOKEN is not configured');
    if (!token.startsWith('duffel_test_')) {
      throw new Error('Duffel adapter requires a duffel_test_ access token');
    }
    return token;
  }

  private async request<T>(
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown; idempotencyKey?: string },
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'duffel-version': DUFFEL_VERSION,
        authorization: `Bearer ${this.accessToken}`,
        ...(init.idempotencyKey ? { 'idempotency-key': init.idempotencyKey } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!response.ok) throw new Error(`Duffel HTTP ${response.status}`);
    return (await response.json()) as T;
  }

  /** Airport IATA code for a city name via Duffel Places (read-only reference data). */
  async suggestAirportIata(query: string): Promise<string | null> {
    const data = await this.request<DuffelPlacesResponse>(
      `/places/suggestions?query=${encodeURIComponent(query)}`,
      { method: 'GET' },
    );
    const places = data.data ?? [];
    const code = (places.find((place) => place.type === 'airport') ?? places[0])?.iata_code;
    return code && /^[A-Z]{3}$/.test(code) ? code : null;
  }

  async searchOffers(params: FlightSearchInput): Promise<NormalizedFlightOffer[]> {
    const passengers = [
      ...Array.from({ length: params.adults }, () => ({ type: 'adult' })),
      // shortcut: Duffel needs a child age; default to 8 until the intake collects real ages.
      ...Array.from({ length: params.children }, () => ({ type: 'child', age: 8 })),
    ];

    const data = await this.request<DuffelOfferListResponse>(
      '/air/offer_requests?return_offers=true',
      {
        method: 'POST',
        body: {
          data: {
            slices: [
              {
                origin: params.originIata,
                destination: params.destIata,
                departure_date: params.departDate,
              },
              {
                origin: params.destIata,
                destination: params.originIata,
                departure_date: params.returnDate,
              },
            ],
            passengers,
            cabin_class: params.cabinClass,
          },
        },
      },
    );

    return (data.data?.offers ?? [])
      .flatMap((offer) => {
        const normalized = toFlightOffer(offer);
        return normalized ? [normalized] : [];
      })
      .slice(0, 8);
  }

  async repriceOffer(offerId: string): Promise<{
    offerId: string;
    totalCents: number;
    currency: string;
    expiresAt: string;
  }> {
    const data = await this.request<DuffelOfferResponse>(
      `/air/offers/${encodeURIComponent(offerId)}`,
      { method: 'GET' },
    );
    const offer = data.data;
    if (!offer?.total_currency) throw new Error('Duffel offer is missing price data');

    return {
      offerId,
      totalCents: toCents(offer.total_amount),
      currency: offer.total_currency,
      expiresAt: offer.expires_at ?? '',
    };
  }

  async createOrder(params: {
    offerId: string;
    idempotencyKey: string;
    passengers: EphemeralTraveler[];
  }): Promise<{
    orderId: string;
    bookingReference: string;
    totalCents: number;
    currency: string;
    isSandbox: boolean;
  }> {
    assertSandboxEnvironment();
    const repriced = await this.repriceOffer(params.offerId);

    const data = await this.request<DuffelOrderResponse>('/air/orders', {
      method: 'POST',
      idempotencyKey: params.idempotencyKey,
      body: {
        data: {
          type: 'instant',
          selected_offers: [params.offerId],
          passengers: params.passengers.map((passenger) => ({
            given_name: passenger.givenName,
            family_name: passenger.familyName,
            email: passenger.email,
            ...(passenger.phoneNumber ? { phone_number: passenger.phoneNumber } : {}),
            ...(passenger.bornOn ? { born_on: passenger.bornOn } : {}),
            ...(passenger.passportNumber ? { passport_number: passenger.passportNumber } : {}),
          })),
          payments: [
            {
              type: 'balance',
              amount: (repriced.totalCents / 100).toFixed(2),
              currency: repriced.currency,
            },
          ],
        },
      },
    });

    const order = data.data;
    if (!order?.id) throw new Error('Duffel did not return an order id');

    return {
      orderId: order.id,
      bookingReference: order.booking_reference ?? '',
      totalCents: toCents(order.total_amount ?? repriced.totalCents / 100),
      currency: order.total_currency ?? repriced.currency,
      isSandbox: true,
    };
  }
}
