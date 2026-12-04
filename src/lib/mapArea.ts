// A search area drawn on the Search & Buy map, turned into Land Portal's polygon filter.
// Land Portal (POST /v2/filter-data): `polygon` = a string of comma-separated "longitude latitude" pairs forming a closed
// ring (first pair = last pair), at least 4 pairs (3 distinct corners + the closing one). It can be combined with counties.

/** One corner of the area: [longitude, latitude]. */
export type LngLat = [number, number];

const valid = ([lng, lat]: LngLat) => Number.isFinite(lng) && Number.isFinite(lat) && Math.abs(lng) <= 180 && Math.abs(lat) <= 90;
const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** The distinct, valid corners of a drawn area, in order (a repeated last corner closing the ring is dropped). */
export function areaCorners(points: LngLat[]): LngLat[] {
  const out: LngLat[] = [];
  for (const p of points) {
    if (!valid(p)) continue;
    const q: LngLat = [round(p[0]), round(p[1])];
    const prev = out[out.length - 1];
    if (prev && prev[0] === q[0] && prev[1] === q[1]) continue;
    out.push(q);
  }
  if (out.length > 1 && out[0][0] === out[out.length - 1][0] && out[0][1] === out[out.length - 1][1]) out.pop();
  return out;
}

/** True when the corners make a searchable area (3 or more distinct corners). */
export function isSearchableArea(points: LngLat[]): boolean {
  return areaCorners(points).length >= 3;
}

/** Land Portal's polygon filter for the drawn area, or null when it has fewer than 3 corners. */
export function polygonFilter(points: LngLat[]): { operator: 'polygon'; value: string } | null {
  const corners = areaCorners(points);
  if (corners.length < 3) return null;
  const ring = [...corners, corners[0]];
  return { operator: 'polygon', value: ring.map(([lng, lat]) => `${lng} ${lat}`).join(',') };
}

/** A GeoJSON polygon feature (typed here so this file needs no map library). */
export interface PolygonFeature {
  type: 'Feature';
  properties: Record<string, never>;
  geometry: { type: 'Polygon'; coordinates: LngLat[][] };
}

/** The area as a closed GeoJSON polygon, for drawing it on the map. */
export function areaGeoJson(points: LngLat[]): PolygonFeature | null {
  const corners = areaCorners(points);
  if (corners.length < 3) return null;
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[...corners, corners[0]]] } };
}

/** Rough size of the area in square miles (spherical excess), to warn about very large areas. */
export function areaSquareMiles(points: LngLat[]): number {
  const c = areaCorners(points);
  if (c.length < 3) return 0;
  const R = 3958.8; // earth radius, miles
  const rad = (d: number) => (d * Math.PI) / 180;
  let sum = 0;
  for (let i = 0; i < c.length; i += 1) {
    const [lng1, lat1] = c[i];
    const [lng2, lat2] = c[(i + 1) % c.length];
    sum += rad(lng2 - lng1) * (2 + Math.sin(rad(lat1)) + Math.sin(rad(lat2)));
  }
  return Math.abs((sum * R * R) / 2);
}
