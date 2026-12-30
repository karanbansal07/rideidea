import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import {
  bearingDegrees,
  computeRouteMetrics,
  directionCosine,
  fuzzCoordinate,
  getNeighborGridCells,
  haversineKm,
  toGridCell,
} from '../src/services/geo.js';
import { scoreRidePair, selectOptimalGroups } from '../src/services/matching.js';
import { calculateFareSplit, estimateTotalFare, recalculateAfterCancellation } from '../src/services/fare.js';
import { RIDE_STATES, canTransition } from '../src/services/lifecycle.js';
import { parseOptionalCoords, parseTimestampMs } from '../src/validation.js';
import { decodeWsFrames, encodeWsFrame } from '../src/ws.js';

const cfg = loadConfig({ nodeEnv: 'test' });
const NOW = Date.now();

const makeRide = (overrides = {}) => ({
  id: overrides.id ?? 1,
  creator_id: overrides.creator_id ?? 1,
  creator_name: overrides.creator_name ?? 'User',
  source: overrides.source ?? 'Station A',
  destination: overrides.destination ?? 'Tech Park',
  max_fellows: overrides.max_fellows ?? 3,
  estimated_fare: overrides.estimated_fare ?? 150,
  departure_time: overrides.departure_time ?? NOW,
  pickup_lat: overrides.pickup_lat ?? 19.0178,
  pickup_lng: overrides.pickup_lng ?? 72.8478,
  dest_lat: overrides.dest_lat ?? 19.0653,
  dest_lng: overrides.dest_lng ?? 72.8687,
  distance_km: overrides.distance_km ?? 6.5,
  split_mode: overrides.split_mode ?? 'equal',
});

test('Matching: 1. Two compatible passengers produce valid normalized score', () => {
  const a = makeRide({ id: 1, creator_id: 1 });
  const b = makeRide({
    id: 2,
    creator_id: 2,
    pickup_lat: 19.0185,
    pickup_lng: 72.8485,
    dest_lat: 19.0660,
    dest_lng: 72.8692,
    departure_time: NOW + 3 * 60_000,
  });

  const res = scoreRidePair(a, b, cfg.matching);
  assert.equal(res.compatible, true);
  assert.equal(res.mode, 'geo');
  assert.ok(res.score > 0.7 && res.score <= 1);
  assert.ok(res.breakdown.pickupScore >= 0 && res.breakdown.pickupScore <= 1);
  assert.ok(res.breakdown.destinationScore >= 0 && res.breakdown.destinationScore <= 1);
  assert.ok(res.breakdown.timeScore >= 0 && res.breakdown.timeScore <= 1);
  assert.ok(res.breakdown.routeScore >= 0 && res.breakdown.routeScore <= 1);
});

test('Matching: 2. Three compatible passengers form an optimal 3-person group', () => {
  const a = makeRide({ id: 1, creator_id: 1, creator_name: 'A', max_fellows: 3 });
  const b = makeRide({ id: 2, creator_id: 2, creator_name: 'B', pickup_lat: 19.0182, pickup_lng: 72.8481, dest_lat: 19.0658, dest_lng: 72.8690, max_fellows: 3 });
  const c = makeRide({ id: 3, creator_id: 3, creator_name: 'C', pickup_lat: 19.0189, pickup_lng: 72.8489, dest_lat: 19.0664, dest_lng: 72.8695, max_fellows: 3 });

  const scored = [
    { ride: b, result: scoreRidePair(a, b, cfg.matching) },
    { ride: c, result: scoreRidePair(a, c, cfg.matching) },
  ];
  const groups = selectOptimalGroups(a, scored, { fareConfig: cfg.fare });
  assert.ok(groups.length > 0);
  assert.equal(groups[0].groupSize, 3);
  assert.equal(groups[0].fareBreakdown.reconciled, true);
  assert.equal(groups[0].fareBreakdown.shares.length, 3);
});

test('Matching: 3. Incompatible destinations rejected', () => {
  const a = makeRide({ id: 1, creator_id: 1 });
  const b = makeRide({
    id: 2,
    creator_id: 2,
    dest_lat: 19.2000,
    dest_lng: 72.9500,
  });
  const res = scoreRidePair(a, b, cfg.matching);
  assert.equal(res.compatible, false);
  assert.equal(res.reason, 'DESTINATION_DISTANCE_EXCEEDED');
});

test('Matching: 4. Opposite travel directions rejected', () => {
  const a = makeRide({
    id: 1,
    creator_id: 1,
    pickup_lat: 19.0500,
    pickup_lng: 72.8500,
    dest_lat: 19.1000,
    dest_lng: 72.8500,
  });
  const b = makeRide({
    id: 2,
    creator_id: 2,
    pickup_lat: 19.0510,
    pickup_lng: 72.8500,
    dest_lat: 19.0000,
    dest_lng: 72.8500,
  });
  const strictCfg = loadConfig({
    nodeEnv: 'test',
    matching: { maxDestinationDistanceKm: 20, maxPickupDistanceKm: 5 },
  });
  const b1 = bearingDegrees(a.pickup_lat, a.pickup_lng, a.dest_lat, a.dest_lng);
  const b2 = bearingDegrees(b.pickup_lat, b.pickup_lng, b.dest_lat, b.dest_lng);
  assert.ok(directionCosine(b1, b2) < -0.9);
  const res = scoreRidePair(a, b, strictCfg.matching);
  assert.equal(res.compatible, false);
  assert.equal(res.reason, 'OPPOSITE_DIRECTION');
});

test('Matching: 5. Excessive pickup distance rejected', () => {
  const a = makeRide({ id: 1, creator_id: 1 });
  const b = makeRide({ id: 2, creator_id: 2, pickup_lat: 19.0500, pickup_lng: 72.8478 });
  const res = scoreRidePair(a, b, cfg.matching);
  assert.equal(res.compatible, false);
  assert.equal(res.reason, 'PICKUP_DISTANCE_EXCEEDED');
});

test('Matching: 6. Excessive departure-time difference rejected', () => {
  const a = makeRide({ id: 1, creator_id: 1, departure_time: NOW });
  const b = makeRide({ id: 2, creator_id: 2, departure_time: NOW + 45 * 60_000 });
  const res = scoreRidePair(a, b, cfg.matching);
  assert.equal(res.compatible, false);
  assert.equal(res.reason, 'TIME_DIFF_EXCEEDED');
});

test('Matching: 20. Passenger capacity respected (2-fellow riders never forced into 3-person group)', () => {
  const a = makeRide({ id: 1, creator_id: 1, max_fellows: 2 });
  const b = makeRide({ id: 2, creator_id: 2, pickup_lat: 19.0180, pickup_lng: 72.8480, max_fellows: 3 });
  const c = makeRide({ id: 3, creator_id: 3, pickup_lat: 19.0182, pickup_lng: 72.8482, max_fellows: 3 });
  const scored = [
    { ride: b, result: scoreRidePair(a, b, cfg.matching) },
    { ride: c, result: scoreRidePair(a, c, cfg.matching) },
  ];
  const groups = selectOptimalGroups(a, scored, { fareConfig: cfg.fare });
  assert.ok(groups.every((g) => g.groupSize <= 2));
});

test('Geo: Haversine, grid cell neighbors, route metrics, and privacy fuzzing', () => {
  const d = haversineKm(19.0178, 72.8478, 19.0653, 72.8687);
  assert.ok(d > 5 && d < 6.5);

  const cell = toGridCell(19.0178, 72.8478, 0.015);
  const neighbors = getNeighborGridCells(19.0178, 72.8478, 1.5, 0.015);
  assert.ok(neighbors.includes(cell));
  assert.ok(neighbors.length >= 4);

  const metrics = computeRouteMetrics(
    { pickupLat: 19.0178, pickupLng: 72.8478, destLat: 19.0653, destLng: 72.8687 },
    { pickupLat: 19.0182, pickupLng: 72.8482, destLat: 19.0658, destLng: 72.8691 }
  );
  assert.ok(metrics.savedKm > 3);
  assert.ok(metrics.overlapRatio > 0.8);

  const fuzzed = fuzzCoordinate(19.0178432, 72.8478912, 3);
  assert.deepEqual(fuzzed, { lat: 19.018, lng: 72.848 });
});

test('Fare: 19. Exact rounding reconciliation (equal and distance-weighted)', () => {
  // ₹100 split equally 3 ways -> 33.34 + 33.33 + 33.33 = 100.00 exactly
  const eq = calculateFareSplit({
    totalFare: 100,
    passengers: [{ userId: 1 }, { userId: 2 }, { userId: 3 }],
    mode: 'equal',
  });
  assert.equal(eq.reconciled, true);
  assert.equal(eq.shares.reduce((s, x) => s + x.amountMinor, 0), 10000);
  assert.deepEqual(eq.shares.map((s) => s.amount), [33.34, 33.33, 33.33]);

  // Distance-weighted split with odd decimal total
  const dist = calculateFareSplit({
    totalFare: 101.01,
    passengers: [
      { userId: 1, distanceKm: 2 },
      { userId: 2, distanceKm: 3 },
      { userId: 3, distanceKm: 5 },
    ],
    mode: 'distance',
    waitingMinutes: 5,
    extraCharges: 10,
    fareConfig: { waitingRatePerMin: 2, freeWaitingMinutes: 3 },
  });
  assert.equal(dist.reconciled, true);
  assert.equal(dist.waitingCharge, 4);
  assert.equal(dist.extraCharges, 10);
  assert.equal(dist.totalFare, 115.01);
  assert.equal(dist.shares.reduce((s, x) => s + x.amountMinor, 0), dist.totalFareMinor);
  assert.ok(dist.shares[2].amount > dist.shares[1].amount);
  assert.ok(dist.shares[1].amount > dist.shares[0].amount);

  const est = estimateTotalFare({ distanceKm: 4, waitingMinutes: 4, config: { minBaseFare: 25, perKmRate: 15, waitingRatePerMin: 2, freeWaitingMinutes: 3 } });
  assert.equal(est.totalFare, 87);
});

test('Fare: 9. Cancellation recalculation flags increased shares for confirmation', () => {
  const res = recalculateAfterCancellation({
    totalFare: 120,
    remainingPassengers: [{ userId: 1 }, { userId: 2 }],
    previousAgreedFares: new Map([[1, 40], [2, 40]]),
    mode: 'equal',
  });
  assert.equal(res.requiresAnyConfirmation, true);
  assert.equal(res.changes[0].previousAmount, 40);
  assert.equal(res.changes[0].proposedAmount, 60);
  assert.equal(res.changes[0].requiresConfirmation, true);
});

test('Lifecycle: 18. Valid and invalid ride state transitions enforced', () => {
  assert.equal(canTransition(RIDE_STATES.SEARCHING, RIDE_STATES.MATCHED), true);
  assert.equal(canTransition(RIDE_STATES.MATCHED, RIDE_STATES.CONFIRMED), true);
  assert.equal(canTransition(RIDE_STATES.CONFIRMED, RIDE_STATES.IN_PROGRESS), true);
  assert.equal(canTransition(RIDE_STATES.IN_PROGRESS, RIDE_STATES.COMPLETED), true);

  // Completed / Cancelled / Expired must NEVER return to Searching
  assert.equal(canTransition(RIDE_STATES.COMPLETED, RIDE_STATES.SEARCHING), false);
  assert.equal(canTransition(RIDE_STATES.CANCELLED, RIDE_STATES.CONFIRMED), false);
  assert.equal(canTransition(RIDE_STATES.EXPIRED, RIDE_STATES.SEARCHING), false);
  assert.equal(canTransition(RIDE_STATES.PENDING, RIDE_STATES.COMPLETED), false);
});

test('Validation: 14. Invalid coordinates and timestamps throw clean errors', () => {
  assert.throws(() => parseOptionalCoords(95, 72, 'pickup'), /Invalid pickup coordinates/);
  assert.throws(() => parseOptionalCoords(19, 200, 'pickup'), /Invalid pickup coordinates/);
  assert.throws(() => parseOptionalCoords(19, null, 'pickup'), /Both latitude and longitude/);
  assert.deepEqual(parseOptionalCoords(19.01, 72.84, 'pickup'), { lat: 19.01, lng: 72.84 });

  assert.throws(() => parseTimestampMs('not-a-date'), /Invalid departureTime/);
  assert.throws(() => parseTimestampMs(Date.now() - 86400_000 * 2), /scheduling window/);
});

test('WebSocket: RFC 6455 frame encode/decode round-trip (masked and unmasked)', () => {
  const payload = JSON.stringify({ event: 'MATCH_FOUND', score: 0.92 });
  const encoded = encodeWsFrame(payload);
  const decoded = decodeWsFrames(encoded);
  assert.equal(decoded.error, null);
  assert.equal(decoded.frames.length, 1);
  assert.equal(decoded.frames[0].opcode, 0x1);
  assert.equal(decoded.frames[0].payload.toString('utf8'), payload);

  // Test masked client frame
  const raw = Buffer.from('{"type":"ping"}', 'utf8');
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const maskedBody = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i++) maskedBody[i] = raw[i] ^ mask[i % 4];
  const clientFrame = Buffer.concat([Buffer.from([0x81, 0x80 | raw.length]), mask, maskedBody]);
  const clientDecoded = decodeWsFrames(clientFrame);
  assert.equal(clientDecoded.frames[0].payload.toString('utf8'), '{"type":"ping"}');
});
