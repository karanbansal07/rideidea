import { Errors } from '../errors.js';
import { withTransaction } from '../db.js';
import { generateRidePin, generateRideReference } from '../auth.js';

export const RIDE_STATES = Object.freeze({
  PENDING: 'PENDING',
  SEARCHING: 'SEARCHING',
  MATCHED: 'MATCHED',
  CONFIRMED: 'CONFIRMED',
  READY: 'READY',
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
});

export const TERMINAL_STATES = new Set([
  RIDE_STATES.COMPLETED,
  RIDE_STATES.CANCELLED,
  RIDE_STATES.EXPIRED,
]);

export const ACTIVE_PARTICIPATION_STATES = new Set([
  RIDE_STATES.PENDING,
  RIDE_STATES.SEARCHING,
  RIDE_STATES.MATCHED,
  RIDE_STATES.CONFIRMED,
  RIDE_STATES.READY,
  RIDE_STATES.IN_PROGRESS,
]);

export const VALID_TRANSITIONS = Object.freeze({
  [RIDE_STATES.PENDING]: new Set([RIDE_STATES.SEARCHING, RIDE_STATES.CANCELLED, RIDE_STATES.EXPIRED]),
  [RIDE_STATES.SEARCHING]: new Set([RIDE_STATES.MATCHED, RIDE_STATES.CONFIRMED, RIDE_STATES.CANCELLED, RIDE_STATES.EXPIRED]),
  [RIDE_STATES.MATCHED]: new Set([RIDE_STATES.SEARCHING, RIDE_STATES.CONFIRMED, RIDE_STATES.CANCELLED, RIDE_STATES.EXPIRED]),
  [RIDE_STATES.CONFIRMED]: new Set([RIDE_STATES.SEARCHING, RIDE_STATES.READY, RIDE_STATES.IN_PROGRESS, RIDE_STATES.CANCELLED, RIDE_STATES.EXPIRED]),
  [RIDE_STATES.READY]: new Set([RIDE_STATES.IN_PROGRESS, RIDE_STATES.CONFIRMED, RIDE_STATES.SEARCHING, RIDE_STATES.CANCELLED]),
  [RIDE_STATES.IN_PROGRESS]: new Set([RIDE_STATES.COMPLETED, RIDE_STATES.CANCELLED]),
  [RIDE_STATES.COMPLETED]: new Set(),
  [RIDE_STATES.CANCELLED]: new Set(),
  [RIDE_STATES.EXPIRED]: new Set(),
});

export function canTransition(fromState, toState) {
  const allowed = VALID_TRANSITIONS[fromState];
  return Boolean(allowed && allowed.has(toState));
}

export function lifecycleToLegacyStatus(lifecycleState) {
  if (lifecycleState === RIDE_STATES.COMPLETED || lifecycleState === RIDE_STATES.CANCELLED || lifecycleState === RIDE_STATES.EXPIRED) {
    return 'closed';
  }
  if (lifecycleState === RIDE_STATES.CONFIRMED || lifecycleState === RIDE_STATES.READY || lifecycleState === RIDE_STATES.IN_PROGRESS) {
    return 'full';
  }
  return 'open';
}

export function recordRideEvent(db, { rideId, actorId = null, eventType, fromState = null, toState = null, payload = {} }) {
  db.prepare(
    `INSERT INTO ride_events (ride_id, actor_id, event_type, from_state, to_state, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(rideId, actorId, eventType, fromState, toState, JSON.stringify(payload || {}), Date.now());
}

/**
 * Transitions a ride strictly following the allowed state graph inside an atomic transaction.
 */
export function transitionRideState(db, { rideId, toState, actorId = null, eventType = null, payload = {}, forceLegacyStatus = null }) {
  if (!Object.values(RIDE_STATES).includes(toState)) {
    throw Errors.badRequest(`Unknown ride state: ${toState}`, 'INVALID_STATE');
  }

  return withTransaction(db, () => {
    const ride = db.prepare('SELECT id, lifecycle_state, status, ride_ref, ride_pin FROM rides WHERE id = ?').get(rideId);
    if (!ride) {
      throw Errors.notFound('Ride not found.');
    }

    const fromState = ride.lifecycle_state || RIDE_STATES.SEARCHING;
    if (fromState === toState) {
      return { fromState, toState, rideRef: ride.ride_ref, ridePin: ride.ride_pin, changed: false };
    }

    if (!canTransition(fromState, toState)) {
      throw Errors.unprocessable(
        `Invalid ride state transition from ${fromState} to ${toState}.`,
        'INVALID_STATE_TRANSITION',
        { fromState, toState, allowed: [...(VALID_TRANSITIONS[fromState] || [])] }
      );
    }

    const nextLegacy = forceLegacyStatus || lifecycleToLegacyStatus(toState);
    const rideRef = ride.ride_ref || generateRideReference();
    const shouldAssignPin =
      !ride.ride_pin && (toState === RIDE_STATES.CONFIRMED || toState === RIDE_STATES.READY || toState === RIDE_STATES.IN_PROGRESS);
    const ridePin = shouldAssignPin ? generateRidePin() : ride.ride_pin;

    db.prepare(
      `UPDATE rides
       SET lifecycle_state = ?, status = ?, ride_ref = ?, ride_pin = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(toState, nextLegacy, rideRef, ridePin, rideId);

    recordRideEvent(db, {
      rideId,
      actorId,
      eventType: eventType || `STATE_${toState}`,
      fromState,
      toState,
      payload,
    });

    return { fromState, toState, rideRef, ridePin, changed: true };
  });
}

export function getRideEvents(db, rideId, { limit = 50 } = {}) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  return db
    .prepare(
      `SELECT e.id, e.ride_id AS rideId, e.actor_id AS actorId, u.name AS actorName,
              e.event_type AS eventType, e.from_state AS fromState, e.to_state AS toState,
              e.payload_json AS payloadJson, e.created_at AS createdAt
       FROM ride_events e
       LEFT JOIN users u ON u.id = e.actor_id
       WHERE e.ride_id = ?
       ORDER BY e.id DESC
       LIMIT ?`
    )
    .all(rideId, safeLimit)
    .map((row) => {
      let payload = {};
      try {
        payload = JSON.parse(row.payloadJson || '{}');
      } catch {
        payload = {};
      }
      return {
        id: row.id,
        rideId: row.rideId,
        actorId: row.actorId,
        actorName: row.actorName || null,
        eventType: row.eventType,
        fromState: row.fromState,
        toState: row.toState,
        payload,
        createdAt: row.createdAt,
      };
    });
}
