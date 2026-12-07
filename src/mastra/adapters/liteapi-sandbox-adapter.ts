import { env } from '../config/env';
import {
  assertSandboxEnvironment,
  type EphemeralGuestContact,
  type NormalizedStayOption,
  type StayBookingAdapter,
  type StaySearchInput,
} from './booking-types';

const FETCH_TIMEOUT_MS = 6_500;
const SANDBOX_BASE_URL = 'https://api.sandbox.liteapi.travel/v3.0';
const CHILD_AGE = 8;

type LiteApiHotel = { id?: string; name?: string };

type LiteApiCancellationPolicy = {
  cancelPolicyInfos?: Array<{ cancelTime?: string; amount?: number; type?: string }>;
};

type LiteApiRate = {
  rateId?: string;
  retailRate?: { total?: Array<{ amount?: number; currency?: string }> };
  cancellationPolicies?: LiteApiCancellationPolicy;
};

type LiteApiHotelRates = {
  hotelId?: string;
  roomTypes?: Array<{ rates?: LiteApiRate[] }>;
};

type LiteApiPrebook = {
  prebookId?: string;
  price?: number;
  currency?: string;
  cancellationPolicies?: LiteApiCancellationPolicy;
};

type LiteApiBooking = {
  bookingId?: string;
  hotelConfirmationCode?: string;
  status?: string;
};

export type LiteApiSandboxAdapterOptions = {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
};

const summarizeCancellation = (policy: LiteApiCancellationPolicy | undefined): string => {
  const info = policy?.cancelPolicyInfos?.[0];
  if (!info) return 'Cancellation policy unavailable in sandbox response';
  const amount = info.amount === undefined || info.amount === 0 ? 'no fee' : `fee ${info.amount}`;
  return `${info.cancelTime ?? 'unknown cutoff'}: ${amount}`;
};

const isSandboxBaseUrl = (baseUrl: string): boolean => {
  try {
    return new URL(baseUrl).hostname.endsWith('sandbox.liteapi.travel');
  } catch {
    return false;
  }
};

export class LiteApiSandboxAdapter implements StayBookingAdapter {
  readonly mode = 'sandbox' as const;

  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: LiteApiSandboxAdapterOptions = {}) {
    assertSandboxEnvironment();
    this.baseUrl = options.baseUrl ?? SANDBOX_BASE_URL;
    if (!isSandboxBaseUrl(this.baseUrl)) {
      throw new Error('LiteAPI adapter requires the sandbox base URL');
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private get apiKey(): string {
    const key = this.options.apiKey ?? env.LITEAPI_API_KEY;
    if (!key) throw new Error('LITEAPI_API_KEY is not configured');
    return key;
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
        'x-api-key': this.apiKey,
        ...(init.idempotencyKey ? { 'idempotency-key': init.idempotencyKey } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!response.ok) throw new Error(`LiteAPI HTTP ${response.status}`);
    return (await response.json()) as T;
  }

  async searchRates(params: StaySearchInput): Promise<NormalizedStayOption[]> {
    const hotels: Array<{ id: string; name?: string }> = params.hotelIds?.length
      ? params.hotelIds.map((id) => ({ id }))
      : await this.findHotels(params);

    if (hotels.length === 0) return [];
    const names = new Map(hotels.map((hotel) => [hotel.id, hotel.name]));

    const data = await this.request<{ data?: LiteApiHotelRates[] }>('/hotels/rates', {
      method: 'POST',
      body: {
        hotelIds: hotels.map((hotel) => hotel.id),
        checkin: params.checkin,
        checkout: params.checkout,
        currency: params.currency,
        guestNationality: 'US',
        occupancies: [
          {
            adults: params.adults,
            children: Array.from({ length: params.children }, () => CHILD_AGE),
          },
        ],
      },
    });

    return (data.data ?? [])
      .flatMap((hotel) => {
        const hotelId = hotel.hotelId ?? 'unknown';
        return (hotel.roomTypes ?? []).flatMap((roomType) =>
          (roomType.rates ?? []).flatMap((rate) => {
            const total = rate.retailRate?.total?.[0];
            if (!rate.rateId || total?.amount === undefined) return [];
            return [
              {
                optionId: rate.rateId,
                name: names.get(hotelId) ?? `Hotel ${hotelId}`,
                area: null,
                nightlyCents: null,
                totalCents: Math.round(total.amount * 100),
                currency: total.currency ?? params.currency,
                rating: null,
                distanceToCenterKm: null,
                cancellationPolicy: summarizeCancellation(rate.cancellationPolicies),
                source: 'liteapi_sandbox',
                verifiedLinks: [],
              },
            ];
          }),
        );
      })
      .slice(0, 8);
  }

  private async findHotels(params: StaySearchInput): Promise<Array<{ id: string; name: string }>> {
    const query = new URLSearchParams({ cityName: params.city, limit: '20' });
    if (params.countryCode) query.set('countryCode', params.countryCode);

    const data = await this.request<{ data?: LiteApiHotel[] }>(`/data/hotels?${query}`, {
      method: 'GET',
    });

    return (data.data ?? []).flatMap((hotel) =>
      hotel.id ? [{ id: hotel.id, name: hotel.name ?? `Hotel ${hotel.id}` }] : [],
    );
  }

  async prebook(rateId: string): Promise<{
    prebookId: string;
    totalCents: number;
    currency: string;
    cancellationPolicy: string;
  }> {
    const data = await this.request<{ data?: LiteApiPrebook }>('/rates/prebook', {
      method: 'POST',
      body: { rateId, usePaymentSdk: false },
    });

    const prebook = data.data;
    if (!prebook?.prebookId || prebook.price === undefined) {
      throw new Error('LiteAPI prebook is missing required fields');
    }

    return {
      prebookId: prebook.prebookId,
      totalCents: Math.round(prebook.price * 100),
      currency: prebook.currency ?? 'EUR',
      cancellationPolicy: summarizeCancellation(prebook.cancellationPolicies),
    };
  }

  async confirmBooking(params: {
    prebookId: string;
    idempotencyKey: string;
    guestContact: EphemeralGuestContact;
  }): Promise<{ bookingId: string; hotelConfirmationCode: string; isSandbox: boolean }> {
    assertSandboxEnvironment();
    const data = await this.request<{ data?: LiteApiBooking }>('/rates/book', {
      method: 'POST',
      idempotencyKey: params.idempotencyKey,
      body: {
        prebookId: params.prebookId,
        guestInfo: {
          guestFirstName: params.guestContact.firstName,
          guestLastName: params.guestContact.lastName,
          guestEmail: params.guestContact.email,
          ...(params.guestContact.phoneNumber
            ? { guestPhone: params.guestContact.phoneNumber }
            : {}),
        },
        payment: { method: 'ACC_CREDIT_CARD' },
      },
    });

    const booking = data.data;
    if (!booking?.bookingId) throw new Error('LiteAPI did not return a booking id');

    return {
      bookingId: booking.bookingId,
      hotelConfirmationCode: booking.hotelConfirmationCode ?? '',
      isSandbox: true,
    };
  }
}
