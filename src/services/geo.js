const EARTH_RADIUS_KM = 6371.0088;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * Great-circle Haversine distance in kilometers.
 */
export function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLng = (lng2 - lng1) * DEG_TO_RAD;
  const rLat1 = lat1 * DEG_TO_RAD;
  const rLat2 = lat2 * DEG_TO_RAD;

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return EARTH_RADIUS_KM * c;
}

/**
 * Estimates road distance using configurable urban road-circuity factor when no routing provider is attached.
 */
export function estimateRoadDistanceKm(straightKm, roadFactor = 1.28) {
  return straightKm * roadFactor;
}

export function estimateTravelMinutes(roadKm, avgSpeedKmh = 22) {
  if (avgSpeedKmh <= 0) return 0;
  return (roadKm / avgSpeedKmh) * 60;
}

/**
 * Initial forward bearing in degrees [0, 360) from point 1 to point 2.
 */
export function bearingDegrees(lat1, lng1, lat2, lng2) {
  const y = Math.sin((lng2 - lng1) * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD);
  const x =
    Math.cos(lat1 * DEG_TO_RAD) * Math.sin(lat2 * DEG_TO_RAD) -
    Math.sin(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * Math.cos((lng2 - lng1) * DEG_TO_RAD);
  const deg = Math.atan2(y, x) * RAD_TO_DEG;
  return (deg + 360) % 360;
}

/**
 * Cosine similarity between two travel bearings in [-1, 1].
 * 1.0 = exact same direction, 0.0 = perpendicular, -1.0 = opposite directions.
 */
export function directionCosine(b1Deg, b2Deg) {
  return Math.cos(((b1Deg - b2Deg) * Math.PI) / 180);
}

/**
 * Converts lat/lng to a discrete spatial grid cell key for O(1) candidate pre-filtering in SQLite.
 */
export function toGridCell(lat, lng, cellSizeDeg = 0.015) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const latIdx = Math.floor(lat / cellSizeDeg);
  const lngIdx = Math.floor(lng / cellSizeDeg);
  return `${latIdx}:${lngIdx}`;
}

/**
 * Returns all grid cell keys intersecting a bounding radius around (lat, lng).
 */
export function getNeighborGridCells(lat, lng, radiusKm, cellSizeDeg = 0.015) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
  const latDelta = radiusKm / 111.0;
  const cosLat = Math.max(0.1, Math.cos(lat * DEG_TO_RAD));
  const lngDelta = radiusKm / (111.0 * cosLat);

  const minLatIdx = Math.floor((lat - latDelta) / cellSizeDeg);
  const maxLatIdx = Math.floor((lat + latDelta) / cellSizeDeg);
  const minLngIdx = Math.floor((lng - lngDelta) / cellSizeDeg);
  const maxLngIdx = Math.floor((lng + lngDelta) / cellSizeDeg);

  const cells = [];
  for (let i = minLatIdx; i <= maxLatIdx; i++) {
    for (let j = minLngIdx; j <= maxLngIdx; j++) {
      cells.push(`${i}:${j}`);
    }
  }
  return cells;
}

/**
 * Rounds coordinates for privacy-aware public location sharing (~110m precision).
 */
export function fuzzCoordinate(lat, lng, decimals = 3) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const factor = 10 ** decimals;
  return {
    lat: Math.round(lat * factor) / factor,
    lng: Math.round(lng * factor) / factor,
  };
}

/**
 * Evaluates combined multi-passenger route geometry for a pickup/dropoff sequence.
 * Uses a fast greedy ordered heuristic appropriate for 2 or 3 passengers.
 */
export function computeRouteMetrics(a, b, { roadFactor = 1.28, avgSpeedKmh = 22 } = {}) {
  const pickupDistKm = haversineKm(a.pickupLat, a.pickupLng, b.pickupLat, b.pickupLng);
  const destDistKm = haversineKm(a.destLat, a.destLng, b.destLat, b.destLng);

  const directA = haversineKm(a.pickupLat, a.pickupLng, a.destLat, a.destLng);
  const directB = haversineKm(b.pickupLat, b.pickupLng, b.destLat, b.destLng);

  const bearingA = bearingDegrees(a.pickupLat, a.pickupLng, a.destLat, a.destLng);
  const bearingB = bearingDegrees(b.pickupLat, b.pickupLng, b.destLat, b.destLng);
  const bearingCos = directA < 0.05 || directB < 0.05 ? 1 : directionCosine(bearingA, bearingB);

  // Best feasible 2-passenger ordering (4 permutations where pickup precedes dropoff)
  const routeCost = (p1, p2, d1, d2) =>
    haversineKm(p1.pickupLat, p1.pickupLng, p2.pickupLat, p2.pickupLng) +
    haversineKm(p2.pickupLat, p2.pickupLng, d1.destLat, d1.destLng) +
    haversineKm(d1.destLat, d1.destLng, d2.destLat, d2.destLng);

  const candidates = [
    routeCost(a, b, a, b),
    routeCost(a, b, b, a),
    routeCost(b, a, a, b),
    routeCost(b, a, b, a),
  ];
  const combinedStraightKm = Math.min(...candidates);
  const sumIndividualKm = Math.max(0.01, directA + directB);
  const maxIndividualKm = Math.max(0.01, directA, directB);

  const sharedRoadKm = estimateRoadDistanceKm(combinedStraightKm, roadFactor);
  const directRoadA = estimateRoadDistanceKm(directA, roadFactor);
  const directRoadB = estimateRoadDistanceKm(directB, roadFactor);

  // Distance saved compared to taking 2 separate autos
  const savedKm = Math.max(0, directRoadA + directRoadB - sharedRoadKm);
  // Detour ratio vs the longer single trip
  const detourRatio = combinedStraightKm / maxIndividualKm;
  const additionalDetourKm = Math.max(0, sharedRoadKm - Math.max(directRoadA, directRoadB));
  // Route overlap ratio [0, 1]
  const overlapRatio = Math.max(0, Math.min(1, (sumIndividualKm - combinedStraightKm) / Math.min(Math.max(0.01, directA), Math.max(0.01, directB))));

  return {
    pickupDistKm: round3(pickupDistKm),
    destDistKm: round3(destDistKm),
    directRoadA: round3(directRoadA),
    directRoadB: round3(directRoadB),
    sharedRoadKm: round3(sharedRoadKm),
    additionalDetourKm: round3(additionalDetourKm),
    savedKm: round3(savedKm),
    detourRatio: round3(detourRatio),
    overlapRatio: round3(overlapRatio),
    bearingCos: round3(bearingCos),
    estimatedTravelMinutes: round1(estimateTravelMinutes(sharedRoadKm, avgSpeedKmh)),
  };
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}
