import { withTransaction } from '../db.js';
import { Errors } from '../errors.js';
import { generateRideReference } from '../auth.js';
import { estimateRoadDistanceKm, fuzzCoordinate, haversineKm, toGridCell } from './geo.js';
import { calculateFareSplit, recalculateAfterCancellation } from './fare.js';
import { RIDE_STATES, recordRideEvent, transitionRideState } from './lifecycle.js';
import { getBlockedUserIdsFor } from './safety.js';

export function getUserRatingStats(db, userId) {
  const row = db
    .prepare('SELECT AVG(score) AS avg_score, COUNT(*) AS cnt FROM ratings WHERE rated_user_id = ?')
    .get(userId);
  const count = Number(row?.cnt || 0);
  const avg = count > 0 ? Math.round(Number(row.avg_score) * 10) / 10 : null;
  return { ratingAvg: avg, ratingCount: count };
}

export function getRatingMapForUsers(db, userIds) {
  const unique = [...new Set(userIds.filter((id) => Number.isInteger(id)))];
  const map = new Map();
  if (unique.length === 0) return map;
  const placeholders = unique.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT rated_user_id, AVG(score) AS avg_score, COUNT(*) AS cnt
       FROM ratings
       WHERE rated_user_id IN (${placeholders})
       GROUP BY rated_user_id`
    )
    .all(...unique);
  for (const row of rows) {
    const count = Number(row.cnt || 0);
    map.set(row.rated_user_id, {
      ratingAvg: count > 0 ? Math.round(Number(row.avg_score) * 10) / 10 : null,
      ratingCount: count,
    });
  }
  return map;
}

export function closeExpiredRides(db, now = Date.now()) {
  const expired = db
    .prepare(
      `SELECT id, lifecycle_state FROM rides
       WHERE status != 'closed'
         AND lifecycle_state NOT IN ('COMPLETED', 'CANCELLED', 'EXPIRED')
         AND expires_at IS NOT NULL
         AND expires_at <= ?`
    )
    .all(now);

  if (expired.length === 0) return 0;

  return withTransaction(db, () => {
    const updateStmt = db.prepare(
      `UPDATE rides SET status = 'closed', lifecycle_state = 'EXPIRED', updated_at = datetime('now') WHERE id = ?`
    );
    for (const r of expired) {
      updateStmt.run(r.id);
      recordRideEvent(db, {
        rideId: r.id,
        eventType: 'RIDE_EXPIRED',
        fromState: r.lifecycle_state,
        toState: RIDE_STATES.EXPIRED,
      });
    }
    return expired.length;
  });
}

/**
 * Batched N+1-free formatter for a list of ride rows (executes at most 3 queries total regardless of ride count).
 */
export function formatRidesBatch(db, rideRows, currentUserId, { includePinForMembers = true } = {}) {
  if (!rideRows || rideRows.length === 0) return [];

  const rideIds = rideRows.map((r) => r.id);
  const ph = rideIds.map(() => '?').join(',');

  // 1. Fetch all members for all rides in one query
  const memberRows = db
    .prepare(
      `SELECT rm.ride_id, rm.user_id AS id, rm.status, rm.joined_at,
              rm.passenger_distance_km, rm.agreed_fare, rm.pending_fare, rm.fare_confirmed,
              u.name
       FROM ride_members rm
       JOIN users u ON u.id = rm.user_id
       WHERE rm.ride_id IN (${ph})
       ORDER BY rm.joined_at ASC`
    )
    .all(...rideIds);

  const membersByRide = new Map();
  const allUserIds = [];
  for (const r of rideRows) allUserIds.push(r.creator_id);
  for (const m of memberRows) {
    allUserIds.push(m.id);
    if (!membersByRide.has(m.ride_id)) membersByRide.set(m.ride_id, []);
    membersByRide.get(m.ride_id).push(m);
  }

  // 2. Fetch all ratings aggregates in one query
  const ratingMap = getRatingMapForUsers(db, allUserIds);

  // 3. Fetch current user's ratings across all rides in one query
  const myRatingsRows = db
    .prepare(`SELECT ride_id, rated_user_id, score FROM ratings WHERE ride_id IN (${ph}) AND rater_id = ?`)
    .all(...rideIds, currentUserId);
  const myRatingsByRide = new Map();
  for (const row of myRatingsRows) {
    if (!myRatingsByRide.has(row.ride_id)) myRatingsByRide.set(row.ride_id, {});
    myRatingsByRide.get(row.ride_id)[row.rated_user_id] = row.score;
  }

  // 4. Pending fare agreements for current user
  const pendingAgreements = db
    .prepare(
      `SELECT id, ride_id, previous_fare, proposed_fare, reason, status
       FROM fare_agreements
       WHERE ride_id IN (${ph}) AND user_id = ? AND status = 'pending'`
    )
    .all(...rideIds, currentUserId);
  const agreementByRide = new Map();
  for (const a of pendingAgreements) agreementByRide.set(a.ride_id, a);

  return rideRows.map((rideRow) => {
    const allRows = membersByRide.get(rideRow.id) || [];
    const myRatingsGiven = myRatingsByRide.get(rideRow.id) || {};

    const enrichUser = (u) => {
      const stats = ratingMap.get(u.id) || { ratingAvg: null, ratingCount: 0 };
      return {
        id: u.id,
        name: u.name,
        ratingAvg: stats.ratingAvg,
        ratingCount: stats.ratingCount,
        myRating: myRatingsGiven[u.id] || null,
        agreedFare: u.agreed_fare ?? null,
        pendingFare: u.pending_fare ?? null,
        fareConfirmed: Boolean(u.fare_confirmed ?? 1),
      };
    };

    const acceptedMembers = allRows.filter((m) => m.status === 'accepted').map(enrichUser);
    const pendingRequests = allRows.filter((m) => m.status === 'pending').map(enrichUser);

    const myRow = allRows.find((m) => m.id === currentUserId);
    const myRequestStatus = rideRow.creator_id === currentUserId ? 'accepted' : myRow ? myRow.status : null;
    const isJoined = myRequestStatus === 'accepted';
    const isCreator = rideRow.creator_id === currentUserId;

    const currentFellows = acceptedMembers.length;
    const maxFellows = rideRow.max_fellows;
    const splitTarget = Math.max(currentFellows, maxFellows);

    const fareBreakdown = calculateFareSplit({
      totalFare: rideRow.estimated_fare,
      passengers: Array.from({ length: splitTarget }, (_, i) => ({
        userId: acceptedMembers[i]?.id ?? -(i + 1),
        name: acceptedMembers[i]?.name ?? null,
        distanceKm: rideRow.distance_km ?? 1,
      })),
      mode: 'equal',
      waitingMinutes: rideRow.waiting_minutes || 0,
      extraCharges: rideRow.extra_charges || 0,
    });

    const perPersonTarget = Math.ceil(rideRow.estimated_fare / splitTarget);
    const perPersonNow = currentFellows > 0 ? Math.ceil(rideRow.estimated_fare / currentFellows) : rideRow.estimated_fare;
    const creatorRating = ratingMap.get(rideRow.creator_id) || { ratingAvg: null, ratingCount: 0 };

    const hasCoords = Number.isFinite(rideRow.pickup_lat) && Number.isFinite(rideRow.pickup_lng);
    const pickupApprox = hasCoords ? fuzzCoordinate(rideRow.pickup_lat, rideRow.pickup_lng) : null;
    const destApprox = Number.isFinite(rideRow.dest_lat) && Number.isFinite(rideRow.dest_lng)
      ? fuzzCoordinate(rideRow.dest_lat, rideRow.dest_lng)
      : null;

    const pendingAgreement = agreementByRide.get(rideRow.id) || null;

    return {
      id: rideRow.id,
      rideRef: rideRow.ride_ref || null,
      ...(includePinForMembers && isJoined && rideRow.ride_pin ? { ridePin: rideRow.ride_pin } : {}),
      creatorId: rideRow.creator_id,
      creatorName: rideRow.creator_name,
      creatorRatingAvg: creatorRating.ratingAvg,
      creatorRatingCount: creatorRating.ratingCount,
      source: rideRow.source,
      destination: rideRow.destination,
      pickupApprox,
      destApprox,
      distanceKm: rideRow.distance_km ?? null,
      departureLabel: rideRow.departure_label,
      departureTime: rideRow.departure_time ?? null,
      maxFellows,
      currentFellows,
      estimatedFare: rideRow.estimated_fare,
      splitMode: rideRow.split_mode || 'equal',
      waitingMinutes: rideRow.waiting_minutes || 0,
      extraCharges: rideRow.extra_charges || 0,
      perPersonTarget,
      perPersonNow,
      fareBreakdown,
      note: rideRow.note,
      durationMinutes: rideRow.duration_minutes,
      expiresAt: rideRow.expires_at,
      isTimeBound: rideRow.expires_at !== null,
      status: rideRow.status,
      lifecycleState: rideRow.lifecycle_state || 'SEARCHING',
      createdAt: rideRow.created_at,
      members: acceptedMembers,
      pendingRequests: isCreator ? pendingRequests : [],
      pendingCount: pendingRequests.length,
      pendingFareAgreement: pendingAgreement
        ? {
            id: pendingAgreement.id,
            previousFare: pendingAgreement.previous_fare,
            proposedFare: pendingAgreement.proposed_fare,
            reason: pendingAgreement.reason,
          }
        : null,
      myRequestStatus,
      isJoined,
      isCreator,
    };
  });
}

export function formatRide(db, rideRow, currentUserId) {
  if (!rideRow) return null;
  return formatRidesBatch(db, [rideRow], currentUserId)[0];
}

export function getRideRowWithCreator(db, rideId) {
  return db
    .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
    .get(rideId);
}

export function getActiveRides(db, currentUserId, { sourceFilter = '', destinationFilter = '', page = 1, limit = 100, statusFilter = 'open' } = {}) {
  closeExpiredRides(db);
  const blocked = getBlockedUserIdsFor(db, currentUserId);
  const src = sourceFilter.trim().toLowerCase();
  const dst = destinationFilter.trim().toLowerCase();

  const where = [];
  const params = [];

  if (statusFilter === 'all') {
    // no filter
  } else if (statusFilter === 'mine') {
    where.push(`(r.creator_id = ? OR EXISTS (SELECT 1 FROM ride_members rm WHERE rm.ride_id = r.id AND rm.user_id = ?))`);
    params.push(currentUserId, currentUserId);
  } else {
    where.push(`r.status = ?`);
    params.push(statusFilter);
  }

  if (src) {
    where.push(`LOWER(r.source) LIKE ?`);
    params.push(`%${src}%`);
  }
  if (dst) {
    where.push(`LOWER(r.destination) LIKE ?`);
    params.push(`%${dst}%`);
  }

  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM rides r ${whereClause}`).get(...params);
  const offset = (page - 1) * limit;

  const rows = db
    .prepare(
      `SELECT r.*, u.name AS creator_name
       FROM rides r
       JOIN users u ON u.id = r.creator_id
       ${whereClause}
       ORDER BY r.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset)
    .filter((r) => !blocked.has(r.creator_id));

  return {
    rides: formatRidesBatch(db, rows, currentUserId),
    meta: {
      page,
      limit,
      total: Number(totalRow?.cnt || 0),
      totalPages: Math.max(1, Math.ceil(Number(totalRow?.cnt || 0) / limit)),
    },
  };
}

export function createRide(db, userId, input, config) {
  const {
    source,
    destination,
    departureLabel = 'Leaving Now',
    departureTime = null,
    maxFellows = 3,
    estimatedFare = 90,
    note = '',
    durationMinutes = null,
    pickupLat = null,
    pickupLng = null,
    destLat = null,
    destLng = null,
    splitMode = 'equal',
    waitingMinutes = 0,
    extraCharges = 0,
  } = input;

  const hasCoords = Number.isFinite(pickupLat) && Number.isFinite(pickupLng) && Number.isFinite(destLat) && Number.isFinite(destLng);
  const pickupCell = hasCoords ? toGridCell(pickupLat, pickupLng, config.matching.gridCellSizeDeg) : null;
  const destCell = hasCoords ? toGridCell(destLat, destLng, config.matching.gridCellSizeDeg) : null;
  const distanceKm = hasCoords
    ? Math.round(estimateRoadDistanceKm(haversineKm(pickupLat, pickupLng, destLat, destLng), config.matching.roadFactor) * 100) / 100
    : null;

  const now = Date.now();
  const expiresAt = durationMinutes !== null ? now + durationMinutes * 60_000 : null;
  const effectiveDeparture = departureTime ?? now;
  const rideRef = generateRideReference();
  const initialShare = Math.ceil(estimatedFare / maxFellows);

  return withTransaction(db, () => {
    const insertRes = db
      .prepare(
        `INSERT INTO rides (
           creator_id, source, destination, departure_label, departure_time,
           max_fellows, estimated_fare, note, duration_minutes, expires_at,
           status, lifecycle_state, ride_ref,
           pickup_lat, pickup_lng, dest_lat, dest_lng, pickup_cell, dest_cell, distance_km,
           split_mode, waiting_minutes, extra_charges, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'SEARCHING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(
        userId,
        source,
        destination,
        departureLabel,
        effectiveDeparture,
        maxFellows,
        estimatedFare,
        note,
        durationMinutes,
        expiresAt,
        rideRef,
        pickupLat,
        pickupLng,
        destLat,
        destLng,
        pickupCell,
        destCell,
        distanceKm,
        splitMode === 'distance' ? 'distance' : 'equal',
        Math.max(0, Math.round(Number(waitingMinutes || 0))),
        Math.max(0, Math.round(Number(extraCharges || 0)))
      );

    const rideId = Number(insertRes.lastInsertRowid);
    db.prepare(
      "INSERT INTO ride_members (ride_id, user_id, status, passenger_distance_km, agreed_fare, fare_confirmed) VALUES (?, ?, 'accepted', ?, ?, 1)"
    ).run(rideId, userId, distanceKm, initialShare);

    recordRideEvent(db, {
      rideId,
      actorId: userId,
      eventType: 'RIDE_REQUEST_CREATED',
      fromState: null,
      toState: RIDE_STATES.SEARCHING,
      payload: { maxFellows, estimatedFare, splitMode: splitMode === 'distance' ? 'distance' : 'equal' },
    });

    const row = getRideRowWithCreator(db, rideId);
    return formatRide(db, row, userId);
  });
}

export function requestToJoinRide(db, rideId, userId) {
  closeExpiredRides(db);
  return withTransaction(db, () => {
    const rideRow = getRideRowWithCreator(db, rideId);
    if (!rideRow || rideRow.status === 'closed') {
      throw Errors.notFound('Ride not found, expired, or closed.');
    }
    if (rideRow.creator_id === userId) {
      throw Errors.badRequest('You are the author of this ride.');
    }

    const blocked = getBlockedUserIdsFor(db, userId);
    if (blocked.has(rideRow.creator_id)) {
      throw Errors.forbidden('You cannot request to join this ride.');
    }

    const existing = db
      .prepare('SELECT status FROM ride_members WHERE ride_id = ? AND user_id = ?')
      .get(rideId, userId);

    if (existing?.status === 'rejected') {
      throw Errors.forbidden('Your request for this ride was declined by the author.');
    }

    let created = false;
    if (!existing) {
      const acceptedCount = db
        .prepare("SELECT COUNT(*) AS count FROM ride_members WHERE ride_id = ? AND status = 'accepted'")
        .get(rideId).count;

      if (acceptedCount >= rideRow.max_fellows) {
        throw Errors.conflict('This auto ride is already full!');
      }

      db.prepare("INSERT INTO ride_members (ride_id, user_id, status, fare_confirmed) VALUES (?, ?, 'pending', 1)").run(
        rideId,
        userId
      );
      created = true;
      recordRideEvent(db, {
        rideId,
        actorId: userId,
        eventType: 'PASSENGER_REQUESTED',
        fromState: rideRow.lifecycle_state,
        toState: rideRow.lifecycle_state,
        payload: { passengerId: userId },
      });
    }

    const updated = getRideRowWithCreator(db, rideId);
    return { ride: formatRide(db, updated, userId), creatorId: rideRow.creator_id, created };
  });
}

export function respondToJoinRequest(db, rideId, authorId, passengerId, decision) {
  closeExpiredRides(db);
  return withTransaction(db, () => {
    const rideRow = getRideRowWithCreator(db, rideId);
    if (!rideRow || rideRow.status === 'closed') {
      throw Errors.notFound('Ride not found or already closed.');
    }
    if (rideRow.creator_id !== authorId) {
      throw Errors.forbidden('Only the ride author can accept or reject requests.');
    }
    if (passengerId === authorId) {
      throw Errors.badRequest('Cannot accept/reject yourself.');
    }

    const memberRow = db
      .prepare('SELECT status FROM ride_members WHERE ride_id = ? AND user_id = ?')
      .get(rideId, passengerId);

    if (!memberRow) {
      throw Errors.notFound('No join request found for this passenger.');
    }

    let autoDeleted = false;
    if (decision === 'accept') {
      if (memberRow.status !== 'accepted') {
        const acceptedCount = db
          .prepare("SELECT COUNT(*) AS count FROM ride_members WHERE ride_id = ? AND status = 'accepted'")
          .get(rideId).count;
        if (acceptedCount >= rideRow.max_fellows) {
          throw Errors.conflict('This ride is already full.');
        }

        const newCount = acceptedCount + 1;
        const perFare = Math.ceil(rideRow.estimated_fare / Math.max(newCount, rideRow.max_fellows));
        db.prepare(
          "UPDATE ride_members SET status = 'accepted', agreed_fare = ?, fare_confirmed = 1 WHERE ride_id = ? AND user_id = ?"
        ).run(perFare, rideId, passengerId);

        recordRideEvent(db, {
          rideId,
          actorId: authorId,
          eventType: 'PASSENGER_JOINED',
          fromState: rideRow.lifecycle_state,
          toState: newCount >= rideRow.max_fellows ? RIDE_STATES.CONFIRMED : rideRow.lifecycle_state,
          payload: { passengerId },
        });

        if (newCount >= rideRow.max_fellows) {
          // Automatically remove full ride from the active board while preserving ride_ref & confirmed lifecycle
          db.prepare(
            "UPDATE rides SET status = 'closed', lifecycle_state = 'CONFIRMED', updated_at = datetime('now') WHERE id = ?"
          ).run(rideId);
          db.prepare("DELETE FROM ride_members WHERE ride_id = ? AND status = 'pending'").run(rideId);
          autoDeleted = true;
        }
      }
    } else {
      db.prepare("UPDATE ride_members SET status = 'rejected' WHERE ride_id = ? AND user_id = ?").run(
        rideId,
        passengerId
      );
      const acceptedCount = db
        .prepare("SELECT COUNT(*) AS count FROM ride_members WHERE ride_id = ? AND status = 'accepted'")
        .get(rideId).count;
      if (acceptedCount < rideRow.max_fellows && rideRow.lifecycle_state !== RIDE_STATES.COMPLETED) {
        db.prepare("UPDATE rides SET status = 'open', updated_at = datetime('now') WHERE id = ?").run(rideId);
      }
      recordRideEvent(db, {
        rideId,
        actorId: authorId,
        eventType: 'PASSENGER_REJECTED',
        fromState: rideRow.lifecycle_state,
        toState: rideRow.lifecycle_state,
        payload: { passengerId },
      });
    }

    const updated = getRideRowWithCreator(db, rideId);
    return { ride: formatRide(db, updated, authorId), autoDeleted, creatorId: rideRow.creator_id };
  });
}

/**
 * Removes a passenger from a ride, re-opens the ride if needed, and calculates
 * fare changes WITHOUT silently increasing remaining passengers' agreed fares.
 */
export function leaveRide(db, rideId, userId, fareConfig = {}) {
  return withTransaction(db, () => {
    const rideRow = getRideRowWithCreator(db, rideId);
    if (!rideRow) throw Errors.notFound('Ride not found.');
    if (rideRow.creator_id === userId) {
      throw Errors.badRequest('Ride author should close the ride instead of leaving.');
    }

    const existing = db
      .prepare('SELECT status FROM ride_members WHERE ride_id = ? AND user_id = ?')
      .get(rideId, userId);

    db.prepare('DELETE FROM ride_members WHERE ride_id = ? AND user_id = ?').run(rideId, userId);

    const remainingRows = db
      .prepare(
        `SELECT rm.user_id, rm.passenger_distance_km, rm.agreed_fare, u.name
         FROM ride_members rm
         JOIN users u ON u.id = rm.user_id
         WHERE rm.ride_id = ? AND rm.status = 'accepted'`
      )
      .all(rideId);
    const remaining = remainingRows.length;

    let fareUpdate = null;
    if (existing?.status === 'accepted' && remaining > 0) {
      const prevMap = new Map();
      for (const r of remainingRows) {
        if (Number.isFinite(Number(r.agreed_fare))) prevMap.set(r.user_id, Number(r.agreed_fare));
      }

      fareUpdate = recalculateAfterCancellation({
        totalFare: rideRow.estimated_fare,
        remainingPassengers: remainingRows.map((r) => ({
          userId: r.user_id,
          name: r.name,
          distanceKm: r.passenger_distance_km ?? rideRow.distance_km ?? 1,
        })),
        previousAgreedFares: prevMap,
        mode: rideRow.split_mode || 'equal',
        waitingMinutes: rideRow.waiting_minutes || 0,
        extraCharges: rideRow.extra_charges || 0,
        fareConfig,
      });

      const insAgreement = db.prepare(
        `INSERT INTO fare_agreements (ride_id, user_id, previous_fare, proposed_fare, reason, status, created_at)
         VALUES (?, ?, ?, ?, 'CO_RIDER_CANCELLED', 'pending', ?)`
      );
      const updPending = db.prepare(
        'UPDATE ride_members SET pending_fare = ?, fare_confirmed = 0 WHERE ride_id = ? AND user_id = ?'
      );

      const now = Date.now();
      for (const ch of fareUpdate.changes) {
        if (ch.requiresConfirmation) {
          insAgreement.run(rideId, ch.userId, ch.previousAmount, ch.proposedAmount, now);
          updPending.run(ch.proposedAmount, rideId, ch.userId);
        }
      }
    }

    if (rideRow.status !== 'closed') {
      const nextStatus = remaining >= rideRow.max_fellows ? 'full' : 'open';
      db.prepare("UPDATE rides SET status = ?, updated_at = datetime('now') WHERE id = ?").run(nextStatus, rideId);
    } else if (rideRow.lifecycle_state === RIDE_STATES.CONFIRMED && remaining < rideRow.max_fellows) {
      // Re-open confirmed ride to searching for replacement matching
      transitionRideState(db, {
        rideId,
        toState: RIDE_STATES.SEARCHING,
        actorId: userId,
        eventType: 'REPLACEMENT_SEARCH_TRIGGERED',
        payload: { remaining },
      });
    }

    recordRideEvent(db, {
      rideId,
      actorId: userId,
      eventType: 'PASSENGER_LEFT',
      fromState: rideRow.lifecycle_state,
      toState: rideRow.lifecycle_state,
      payload: { remaining, fareChanged: Boolean(fareUpdate?.requiresAnyConfirmation) },
    });

    return {
      ok: true,
      remaining,
      creatorId: rideRow.creator_id,
      fareUpdate,
      remainingUserIds: remainingRows.map((r) => r.user_id),
    };
  });
}

export function decideFareAgreement(db, agreementId, userId, accept) {
  return withTransaction(db, () => {
    const ag = db.prepare('SELECT * FROM fare_agreements WHERE id = ?').get(agreementId);
    if (!ag) throw Errors.notFound('Fare change agreement not found.');
    if (ag.user_id !== userId) throw Errors.forbidden('This fare agreement does not belong to you.');
    if (ag.status !== 'pending') {
      throw Errors.conflict('This fare agreement has already been decided.');
    }

    const nextStatus = accept ? 'accepted' : 'declined';
    db.prepare('UPDATE fare_agreements SET status = ?, decided_at = ? WHERE id = ?').run(nextStatus, Date.now(), agreementId);

    if (accept) {
      db.prepare(
        'UPDATE ride_members SET agreed_fare = ?, pending_fare = NULL, fare_confirmed = 1 WHERE ride_id = ? AND user_id = ?'
      ).run(ag.proposed_fare, ag.ride_id, userId);
    } else {
      db.prepare('DELETE FROM ride_members WHERE ride_id = ? AND user_id = ?').run(ag.ride_id, userId);
    }

    recordRideEvent(db, {
      rideId: ag.ride_id,
      actorId: userId,
      eventType: accept ? 'FARE_CHANGE_ACCEPTED' : 'FARE_CHANGE_DECLINED',
      payload: { agreementId, previousFare: ag.previous_fare, proposedFare: ag.proposed_fare },
    });

    return { agreementId, rideId: ag.ride_id, status: nextStatus, agreedFare: accept ? ag.proposed_fare : null };
  });
}

export function closeRide(db, rideId, userId) {
  return withTransaction(db, () => {
    const rideRow = db.prepare('SELECT * FROM rides WHERE id = ?').get(rideId);
    if (!rideRow) throw Errors.notFound('Ride not found.');
    if (rideRow.creator_id !== userId) {
      throw Errors.forbidden('Only the creator can close this ride.');
    }

    const members = db.prepare('SELECT user_id FROM ride_members WHERE ride_id = ?').all(rideId).map((r) => r.user_id);

    if (rideRow.lifecycle_state && !['COMPLETED', 'CANCELLED', 'EXPIRED'].includes(rideRow.lifecycle_state)) {
      db.prepare(
        "UPDATE rides SET status = 'closed', lifecycle_state = 'CANCELLED', updated_at = datetime('now') WHERE id = ?"
      ).run(rideId);
      recordRideEvent(db, {
        rideId,
        actorId: userId,
        eventType: 'RIDE_CANCELLED',
        fromState: rideRow.lifecycle_state,
        toState: RIDE_STATES.CANCELLED,
      });
    } else {
      db.prepare("UPDATE rides SET status = 'closed', updated_at = datetime('now') WHERE id = ?").run(rideId);
    }

    return { ok: true, rideId, memberUserIds: members };
  });
}
