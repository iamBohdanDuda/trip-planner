import { z } from 'zod';

const isCalendarDate = (value: string): boolean => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

export const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isCalendarDate, 'Invalid calendar date');

export const IataSchema = z.string().regex(/^[A-Z]{3}$/);

const assertIata = (value: string, field: string): void => {
  if (!IataSchema.safeParse(value).success) {
    throw new Error(`${field} must be a 3-letter uppercase IATA code`);
  }
};

const assertIsoDate = (value: string, field: string): void => {
  if (!IsoDateSchema.safeParse(value).success) {
    throw new Error(`${field} must be a valid YYYY-MM-DD calendar date`);
  }
};

const assertNonNegativeInt = (value: number, field: string): void => {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer`);
  }
};

const assertAdultCount = (value: number, field: string): void => {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive integer`);
  }
};

const assertDateOrder = (start: string, end: string, fields: string): void => {
  if (end < start) throw new Error(`${fields} must be in chronological order`);
};

const assertCurrency = (value: string): void => {
  if (!/^[A-Z]{3}$/.test(value)) {
    throw new Error('currency must be a 3-letter uppercase ISO-4217 code');
  }
};

export function buildGoogleFlightsLink(p: {
  originIata: string;
  destIata: string;
  departDate: string;
  returnDate: string;
  adults: number;
  currency: string;
}): string {
  assertIata(p.originIata, 'originIata');
  assertIata(p.destIata, 'destIata');
  assertIsoDate(p.departDate, 'departDate');
  assertIsoDate(p.returnDate, 'returnDate');
  assertDateOrder(p.departDate, p.returnDate, 'departDate/returnDate');
  assertAdultCount(p.adults, 'adults');
  assertCurrency(p.currency);

  const query = `Flights from ${p.originIata} to ${p.destIata} departing ${p.departDate} returning ${p.returnDate}`;
  const url = new URL('https://www.google.com/travel/flights');
  url.searchParams.set('q', query);
  url.searchParams.set('curr', p.currency);
  return url.toString();
}

export function buildBookingComSearchLink(p: {
  city: string;
  checkin: string;
  checkout: string;
  adults: number;
  children: number;
  stayType: 'apartment' | 'hotel' | 'either';
  currency: string;
}): string {
  assertIsoDate(p.checkin, 'checkin');
  assertIsoDate(p.checkout, 'checkout');
  assertDateOrder(p.checkin, p.checkout, 'checkin/checkout');
  assertAdultCount(p.adults, 'adults');
  assertNonNegativeInt(p.children, 'children');
  assertCurrency(p.currency);
  if (!p.city.trim()) throw new Error('city must not be empty');

  const url = new URL('https://www.booking.com/searchresults.html');
  url.searchParams.set('ss', p.city);
  url.searchParams.set('checkin', p.checkin);
  url.searchParams.set('checkout', p.checkout);
  url.searchParams.set('group_adults', String(p.adults));
  url.searchParams.set('group_children', String(p.children));
  url.searchParams.set('selected_currency', p.currency);
  if (p.stayType === 'apartment') {
    url.searchParams.set('nflt', 'ht_id=201'); // Apartments property-type filter
  }
  return url.toString();
}

export function buildAirbnbSearchLink(p: {
  citySlug: string;
  checkin: string;
  checkout: string;
  adults: number;
  children: number;
}): string {
  assertIsoDate(p.checkin, 'checkin');
  assertIsoDate(p.checkout, 'checkout');
  assertDateOrder(p.checkin, p.checkout, 'checkin/checkout');
  assertAdultCount(p.adults, 'adults');
  assertNonNegativeInt(p.children, 'children');
  if (!p.citySlug.trim()) throw new Error('citySlug must not be empty');

  const slug = encodeURIComponent(p.citySlug.trim().replace(/\s+/g, '-'));
  const url = new URL(`https://www.airbnb.com/s/${slug}/homes`);
  url.searchParams.set('checkin', p.checkin);
  url.searchParams.set('checkout', p.checkout);
  url.searchParams.set('adults', String(p.adults));
  if (p.children > 0) url.searchParams.set('children', String(p.children));
  return url.toString();
}

export function buildKayakCarsLink(p: {
  pickupIata: string;
  pickupDate: string;
  dropoffDate: string;
}): string {
  assertIata(p.pickupIata, 'pickupIata');
  assertIsoDate(p.pickupDate, 'pickupDate');
  assertIsoDate(p.dropoffDate, 'dropoffDate');
  assertDateOrder(p.pickupDate, p.dropoffDate, 'pickupDate/dropoffDate');

  return `https://www.kayak.com/cars/${p.pickupIata}/${p.pickupDate}/${p.dropoffDate}`;
}

export function buildDiscoverCarsLink(p: {
  pickupIata: string;
  pickupDate: string;
  dropoffDate: string;
}): string {
  assertIata(p.pickupIata, 'pickupIata');
  assertIsoDate(p.pickupDate, 'pickupDate');
  assertIsoDate(p.dropoffDate, 'dropoffDate');
  assertDateOrder(p.pickupDate, p.dropoffDate, 'pickupDate/dropoffDate');

  const url = new URL('https://www.discovercars.com/search');
  url.searchParams.set('pickupLocation', p.pickupIata);
  url.searchParams.set('dropoffLocation', p.pickupIata);
  url.searchParams.set('pickupDate', p.pickupDate);
  url.searchParams.set('dropoffDate', p.dropoffDate);
  return url.toString();
}

export function buildGoogleMapsPoiLink(p: { name: string; lat: number; lon: number }): string {
  if (!p.name.trim()) throw new Error('name must not be empty');
  if (!Number.isFinite(p.lat) || p.lat < -90 || p.lat > 90) {
    throw new Error('lat must be a finite number between -90 and 90');
  }
  if (!Number.isFinite(p.lon) || p.lon < -180 || p.lon > 180) {
    throw new Error('lon must be a finite number between -180 and 180');
  }

  const url = new URL('https://www.google.com/maps/search/');
  url.searchParams.set('api', '1');
  url.searchParams.set('query', `${p.name} ${p.lat},${p.lon}`);
  return url.toString();
}
