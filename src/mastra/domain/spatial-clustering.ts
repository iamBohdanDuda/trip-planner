export const CLUSTER_RADIUS_KM = 2.5;
const EARTH_RADIUS_KM = 6_371;

export type Coordinates = { lat: number; lon: number };

export type ClusterablePoi = {
  id: string;
  name: string;
  lat: number;
  lon: number;
  indoor?: boolean;
  /** 0 = Sunday … 6 = Saturday. */
  closedDays?: number[];
  advanceBookingRequired?: boolean;
  appealScore?: number;
};

export type DayWindow = {
  date: string;
  rainExpected?: boolean;
};

export type NeighborhoodZone = {
  centroid: Coordinates;
  radiusKm: number;
  pois: ClusterablePoi[];
};

export type DayPlan = {
  date: string;
  weekday: number;
  zones: NeighborhoodZone[];
  advanceBookingRequired: string[];
  rainSwapAlternatives: string[];
};

const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;

export const haversineKm = (a: Coordinates, b: Coordinates): number => {
  const dLat = toRadians(b.lat - a.lat);
  const dLon = toRadians(b.lon - a.lon);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
};

const weekdayOf = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();

const centroidOf = (pois: ClusterablePoi[]): Coordinates => ({
  lat: pois.reduce((sum, poi) => sum + poi.lat, 0) / pois.length,
  lon: pois.reduce((sum, poi) => sum + poi.lon, 0) / pois.length,
});

export const clusterPois = (
  pois: ClusterablePoi[],
  maxRadiusKm = CLUSTER_RADIUS_KM,
): NeighborhoodZone[] => {
  const zones: NeighborhoodZone[] = [];

  for (const poi of [...pois].sort((a, b) => a.id.localeCompare(b.id))) {
    let best: { zone: NeighborhoodZone; distance: number } | null = null;
    for (const zone of zones) {
      const distance = haversineKm(zone.centroid, poi);
      if (distance <= maxRadiusKm && (!best || distance < best.distance)) {
        best = { zone, distance };
      }
    }

    if (!best) {
      zones.push({ centroid: { lat: poi.lat, lon: poi.lon }, radiusKm: 0, pois: [poi] });
      continue;
    }

    best.zone.pois.push(poi);
    best.zone.centroid = centroidOf(best.zone.pois);
    best.zone.radiusKm = Math.max(
      ...best.zone.pois.map((member) => haversineKm(best.zone.centroid, member)),
    );
  }

  return zones;
};

/**
 * Assigns each POI to the earliest day it is open (balancing load), drops POIs whose
 * `closedDays` cover every planned day, then clusters each day's POIs into <= 2.5 km zones.
 * On rainy days indoor POIs are planned and outdoor ones become swap alternatives.
 */
export const buildDayPlans = (
  pois: ClusterablePoi[],
  days: DayWindow[],
  maxRadiusKm = CLUSTER_RADIUS_KM,
): DayPlan[] => {
  const planned = [...days]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((day) => ({ ...day, weekday: weekdayOf(day.date), pois: [] as ClusterablePoi[] }));

  for (const poi of [...pois].sort((a, b) => a.id.localeCompare(b.id))) {
    const openDays = planned.filter((day) => !(poi.closedDays ?? []).includes(day.weekday));
    if (openDays.length === 0) continue;

    const target = openDays.reduce((best, day) => (day.pois.length < best.pois.length ? day : best));
    target.pois.push(poi);
  }

  return planned.map((day) => {
    let dayPois = day.pois;
    const rainSwapAlternatives: string[] = [];

    if (day.rainExpected) {
      const indoor = dayPois.filter((poi) => poi.indoor);
      if (indoor.length > 0) {
        rainSwapAlternatives.push(...dayPois.filter((poi) => !poi.indoor).map((poi) => poi.name));
        dayPois = indoor;
      }
    }

    return {
      date: day.date,
      weekday: day.weekday,
      zones: clusterPois(dayPois, maxRadiusKm),
      advanceBookingRequired: dayPois
        .filter((poi) => poi.advanceBookingRequired)
        .map((poi) => poi.name),
      rainSwapAlternatives,
    };
  });
};
