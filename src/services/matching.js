import crypto from 'node:crypto';
import { withTransaction } from '../db.js';
import { Errors } from '../errors.js';
import { computeRouteMetrics, getNeighborGridCells, haversineKm } from './geo.js';
import { calculateFareSplit, estimateTotalFare } from './fare.js';
import { RIDE_STATES, recordRideEvent, transitionRideState } from './lifecycle.js';
import { getBlockedUserIdsFor } from './safety.js';

function clamp01(val) {
  return Math.max(0, Math.min(1, val));
}

function round4(val) {
  return Math.round(val * 10000) / 10000;
}

function hasValidCoords(ride) {
  return (
    Number.isFinite(ride.pickup_lat ?? ride.pickupLat) &&
    Number.isFinite(ride.pickup_lng ?? ride.pickupLng) &&
    Number.isFinite(ride.dest_lat ?? ride.destLat) &&
    Number.isFinite(ride.dest_lng ?? ride.destLng)
  );
}

function normalizeRideCoords(ride) {
  return {
    id: ride.id,
    creatorId: ride.creator_id ?? ride.creatorId,
    source: ride.source,
    destination: ride.destination,
    maxFellows: ride.max_fellows ?? ride.maxFellows ?? 3,
    estimatedFare: ride.estimated_fare ?? ride.estimatedFare ?? 90,
    departureTime: ride.departure_time ?? ride.departureTime ?? Date.now(),
    pickupLat: ride.pickup_lat ?? ride.pickupLat,
    pickupLng: ride.pickup_lng ?? ride.pickupLng,
    destLat: ride.dest_lat ?? ride.destLat,
    destLng: ride.dest_lng ?? ride.destLng,
    distanceKm: ride.distance_km ?? ride.distanceKm ?? null,
    splitMode: ride.split_mode ?? ride.splitMode ?? 'equal',
    creatorName: ride.creator_name ?? ride.creatorName ?? null,
  };
}

/**
 * Pure pairwise compatibility check and weighted MATCH_SCORE computation in [0, 1].
 */
export function scoreRidePair(rideA, rideB, matchConfig) {
  const a = normalizeRideCoords(rideA);
  const b = normalizeRideCoords(rideB);

  const timeDiffMinutes = Math.abs((a.departureTime || 0) - (b.departureTime || 0)) / 60_000;
  if (timeDiffMinutes > matchConfig.maxDepartureDiffMinutes) {
    return { compatible: false, reason: 'TIME_DIFF_EXCEEDED', timeDiffMinutes: Math.round(timeDiffMinutes * 10) / 10 };
  }

  // Fallback text-based compatibility when coordinates are not provided
  if (!hasValidCoords(a) || !hasValidCoords(b)) {
    const srcA = String(a.source || '').trim().toLowerCase();
    const srcB = String(b.source || '').trim().toLowerCase();
    const dstA = String(a.destination || '').trim().toLowerCase();
    const dstB = String(b.destination || '').trim().toLowerCase();
    const srcMatch = srcA === srcB ? 1 : srcA.includes(srcB) || srcB.includes(srcA) ? 0.7 : 0;
    const dstMatch = dstA === dstB ? 1 : dstA.includes(dstB) || dstB.includes(dstA) ? 0.7 : 0;
    if (srcMatch === 0 || dstMatch === 0) {
      return { compatible: false, reason: 'TEXT_ROUTE_MISMATCH' };
    }
    const timeScore = clamp01(1 - timeDiffMinutes / matchConfig.maxDepartureDiffMinutes);
    const routeScore = (srcMatch + dstMatch) / 2;
    const w = matchConfig.weights;
    const score = clamp01(w.pickup * srcMatch + w.destination * dstMatch + w.time * timeScore + w.route * routeScore);
    return {
      compatible: score >= matchConfig.minMatchScore,
      mode: 'text',
      score: round4(score),
      breakdown: {
        pickupScore: round4(srcMatch),
        destinationScore: round4(dstMatch),
        timeScore: round4(timeScore),
        routeScore: round4(routeScore),
      },
      timeDiffMinutes: Math.round(timeDiffMinutes * 10) / 10,
      metrics: null,
    };
  }

  const metrics = computeRouteMetrics(a, b, {
    roadFactor: matchConfig.roadFactor,
    avgSpeedKmh: matchConfig.avgSpeedKmh,
  });

  if (metrics.pickupDistKm > matchConfig.maxPickupDistanceKm) {
    return { compatible: false, reason: 'PICKUP_DISTANCE_EXCEEDED', metrics };
  }
  if (metrics.destDistKm > matchConfig.maxDestinationDistanceKm) {
    return { compatible: false, reason: 'DESTINATION_DISTANCE_EXCEEDED', metrics };
  }
  if (metrics.bearingCos < matchConfig.minBearingCosine) {
    return { compatible: false, reason: 'OPPOSITE_DIRECTION', metrics };
  }
  if (metrics.detourRatio > matchConfig.maxDetourRatio) {
    return { compatible: false, reason: 'DETOUR_RATIO_EXCEEDED', metrics };
  }

  const pickupScore = clamp01(1 - metrics.pickupDistKm / matchConfig.maxPickupDistanceKm);
  const destinationScore = clamp01(1 - metrics.destDistKm / matchConfig.maxDestinationDistanceKm);
  const timeScore = clamp01(1 - timeDiffMinutes / matchConfig.maxDepartureDiffMinutes);
  const directionScore = clamp01((metrics.bearingCos + 1) / 2);
  const detourScore = clamp01(1 - Math.max(0, metrics.detourRatio - 1) / Math.max(0.05, matchConfig.maxDetourRatio - 1));
  const routeScore = clamp01(0.45 * metrics.overlapRatio + 0.35 * directionScore + 0.2 * detourScore);

  const w = matchConfig.weights;
  const totalScore = clamp01(
    w.pickup * pickupScore +
      w.destination * destinationScore +
      w.time * timeScore +
      w.route * routeScore
  );

  if (totalScore < matchConfig.minMatchScore) {
    return { compatible: false, reason: 'SCORE_BELOW_THRESHOLD', score: round4(totalScore), metrics };
  }

  return {
    compatible: true,
    mode: 'geo',
    score: round4(totalScore),
    breakdown: {
      pickupScore: round4(pickupScore),
      destinationScore: round4(destinationScore),
      timeScore: round4(timeScore),
      routeScore: round4(routeScore),
    },
    timeDiffMinutes: Math.round(timeDiffMinutes * 10) / 10,
    metrics,
  };
}

/**
 * Finds candidate open/searching rides using geographic grid-cell pre-filtering
 * so we never compare every request against every ride in the database.
 */
export function queryCandidateRides(db, targetRide, matchConfig, { userId = null, limit = 50 } = {}) {
  const blocked = userId ? getBlockedUserIdsFor(db, userId) : new Set();
  const now = Date.now();
  const targetTime = targetRide.departure_time ?? now;
  const windowMs = matchConfig.maxDepartureDiffMinutes * 60_000;

  let rows;
  if (Number.isFinite(targetRide.pickup_lat) && Number.isFinite(targetRide.pickup_lng)) {
    const pickupCells = getNeighborGridCells(
      targetRide.pickup_lat,
      targetRide.pickup_lng,
      matchConfig.maxPickupDistanceKm,
      matchConfig.gridCellSizeDeg
    );
    const destCells = getNeighborGridCells(
      targetRide.dest_lat,
      targetRide.dest_lng,
      matchConfig.maxDestinationDistanceKm,
      matchConfig.gridCellSizeDeg
    );
    const pPh = pickupCells.map(() => '?').join(',');
    const dPh = destCells.map(() => '?').join(',');

    rows = db
      .prepare(
        `SELECT r.*, u.name AS creator_name
         FROM rides r
         JOIN users u ON u.id = r.creator_id
         WHERE r.id != ?
           AND r.creator_id != ?
           AND r.status = 'open'
           AND r.lifecycle_state IN ('SEARCHING', 'MATCHED')
           AND (r.expires_at IS NULL OR r.expires_at > ?)
           AND (
             (r.pickup_cell IN (${pPh}) AND r.dest_cell IN (${dPh}))
             OR r.pickup_cell IS NULL
           )
           AND (r.departure_time IS NULL OR ABS(r.departure_time - ?) <= ?)
         ORDER BY r.id DESC
         LIMIT ?`
      )
      .all(targetRide.id, targetRide.creator_id, now, ...pickupCells, ...destCells, targetTime, windowMs, limit);
  } else {
    rows = db
      .prepare(
        `SELECT r.*, u.name AS creator_name
         FROM rides r
         JOIN users u ON u.id = r.creator_id
         WHERE r.id != ?
           AND r.creator_id != ?
           AND r.status = 'open'
           AND r.lifecycle_state IN ('SEARCHING', 'MATCHED')
           AND (r.expires_at IS NULL OR r.expires_at > ?)
           AND (r.departure_time IS NULL OR ABS(r.departure_time - ?) <= ?)
         ORDER BY r.id DESC
         LIMIT ?`
      )
      .all(targetRide.id, targetRide.creator_id, now, targetTime, windowMs, limit);
  }

  return rows.filter((r) => !blocked.has(r.creator_id));
}

/**
 * Selects optimal 2- and 3-passenger groups minimizing detour and wait time while maximizing route score.
 */
export function selectOptimalGroups(anchorRide, scoredCandidates, { maxProposals = 5, fareConfig = {} } = {}) {
  const anchor = normalizeRideCoords(anchorRide);
  const compatible = scoredCandidates
    .filter((c) => c.result.compatible)
    .sort((x, y) => y.result.score - x.result.score)
    .slice(0, 12);

  if (compatible.length === 0) return [];

  const groups = [];
  const evalGroup = (members, pairScores) => {
    const groupSize = members.length;
    const minCapacity = Math.min(...members.map((m) => m.maxFellows));
    if (groupSize > minCapacity) return null;

    const avgScore = pairScores.reduce((s, x) => s + x.score, 0) / pairScores.length;
    const times = members.map((m) => m.departureTime || Date.now());
    const maxWaitMinutes = (Math.max(...times) - Math.min(...times)) / 60_000;
    const maxDetourKm = Math.max(0, ...pairScores.map((x) => x.metrics?.additionalDetourKm || 0));

    // Composite optimization objective (higher is better)
    const objective = avgScore - maxDetourKm * 0.04 - maxWaitMinutes * 0.008 + (groupSize === 3 ? 0.05 : 0);

    const tripDistKm = members.reduce((max, m) => Math.max(max, m.distanceKm || 0), 0) ||
      Math.max(...pairScores.map((x) => x.metrics?.sharedRoadKm || 0), 0);
    const estTotal = members.some((m) => m.estimatedFare > 0)
      ? Math.max(...members.map((m) => m.estimatedFare || 0))
      : estimateTotalFare({ distanceKm: tripDistKm, config: fareConfig }).totalFare;

    const splitMode = members.some((m) => m.splitMode === 'distance') && members.every((m) => Number.isFinite(m.distanceKm) && m.distanceKm > 0)
      ? 'distance'
      : 'equal';

    const fareBreakdown = calculateFareSplit({
      totalFare: estTotal,
      passengers: members.map((m) => ({ userId: m.creatorId, name: m.creatorName, distanceKm: m.distanceKm })),
      mode: splitMode,
      currency: fareConfig.currency || 'INR',
      fareConfig,
    });

    return {
      groupSize,
      members,
      score: round4(avgScore),
      objective: round4(objective),
      detourKm: Math.round(maxDetourKm * 1000) / 1000,
      waitMinutes: Math.round(maxWaitMinutes * 10) / 10,
      fareBreakdown,
      scoreBreakdown: pairScores[0].breakdown,
    };
  };

  // Evaluate 2-passenger groups
  for (const cand of compatible) {
    const b = normalizeRideCoords(cand.ride);
    const group = evalGroup([anchor, b], [cand.result]);
    if (group) groups.push(group);
  }

  // Evaluate 3-passenger groups when capacity permits
  if (anchor.maxFellows >= 3 && compatible.length >= 2) {
    const topForTriples = compatible.slice(0, 8);
    for (let i = 0; i < topForTriples.length; i++) {
      for (let j = i + 1; j < topForTriples.length; j++) {
        const b = normalizeRideCoords(topForTriples[i].ride);
        const c = normalizeRideCoords(topForTriples[j].ride);
        if (b.creatorId === c.creatorId) continue;
        if (b.maxFellows < 3 || c.maxFellows < 3) continue;

        // Check pair compatibility between b and c too (ensuring tight triangle)
        const bcCompatible =
          hasValidCoords(b) && hasValidCoords(c)
            ? haversineKm(b.pickupLat, b.pickupLng, c.pickupLat, c.pickupLng) <= 2.5 &&
              haversineKm(b.destLat, b.destLng, c.destLat, c.destLng) <= 3.5
            : true;
        if (!bcCompatible) continue;

        const group = evalGroup([anchor, b, c], [topForTriples[i].result, topForTriples[j].result]);
        if (group) groups.push(group);
      }
    }
  }

  groups.sort((x, y) => y.objective - x.objective || y.score - x.score);
  return groups.slice(0, maxProposals);
}

/**
 * Finds and ranks compatible matches for a ride request. Optionally persists the best proposals.
 */
export function findMatchesForRide(db, rideId, config, { userId = null, persist = false, maxProposals = 5 } = {}) {
  const targetRide = db
    .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
    .get(rideId);
  if (!targetRide) throw Errors.notFound('Ride not found.');

  const candidates = queryCandidateRides(db, targetRide, config.matching, { userId: userId ?? targetRide.creator_id });
  const scored = candidates.map((ride) => ({
    ride,
    result: scoreRidePair(targetRide, ride, config.matching),
  }));

  const optimalGroups = selectOptimalGroups(targetRide, scored, {
    maxProposals,
    fareConfig: config.fare,
  });

  if (!persist || optimalGroups.length === 0) {
    return { rideId, candidatesEvaluated: candidates.length, groups: optimalGroups, proposals: [] };
  }

  const proposals = withTransaction(db, () => {
    const now = Date.now();
    const expiresAt = now + 5 * 60_000;
    const saved = [];

    for (const grp of optimalGroups.slice(0, 3)) {
      const proposalRef = `MP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const memberIds = grp.members.map((m) => m.creatorId).sort((a, b) => a - b);

      // Deduplicate active pending proposal for the same set of users
      const existingRows = db
        .prepare(
          `SELECT mp.id, GROUP_CONCAT(mpm.user_id) AS uids
           FROM match_proposals mp
           JOIN match_proposal_members mpm ON mpm.proposal_id = mp.id
           WHERE mp.status = 'pending' AND mp.expires_at > ?
           GROUP BY mp.id`
        )
        .all(now);
      const dupKey = memberIds.join(',');
      if (existingRows.some((r) => String(r.uids || '').split(',').map(Number).sort((a, b) => a - b).join(',') === dupKey)) {
        continue;
      }

      const pRes = db
        .prepare(
          `INSERT INTO match_proposals (
             proposal_ref, ride_id, group_size, score, score_breakdown_json,
             fare_breakdown_json, detour_km, wait_minutes, status, expires_at, created_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
        )
        .run(
          proposalRef,
          rideId,
          grp.groupSize,
          grp.score,
          JSON.stringify(grp.scoreBreakdown),
          JSON.stringify(grp.fareBreakdown),
          grp.detourKm,
          grp.waitMinutes,
          expiresAt,
          now
        );
      const proposalId = Number(pRes.lastInsertRowid);

      const insMember = db.prepare(
        `INSERT INTO match_proposal_members (proposal_id, ride_id, user_id, decision, quoted_fare)
         VALUES (?, ?, ?, 'pending', ?)`
      );
      for (const m of grp.members) {
        const share = grp.fareBreakdown.shares.find((s) => s.userId === m.creatorId);
        insMember.run(proposalId, m.id, m.creatorId, share ? Math.round(share.amount) : null);
      }

      saved.push({ id: proposalId, proposalRef, ...grp, status: 'pending', expiresAt });
    }

    if (saved.length > 0 && targetRide.lifecycle_state === RIDE_STATES.SEARCHING) {
      transitionRideState(db, {
        rideId,
        toState: RIDE_STATES.MATCHED,
        actorId: userId,
        eventType: 'MATCH_FOUND',
        payload: { proposalCount: saved.length },
      });
    }

    return saved;
  });

  return { rideId, candidatesEvaluated: candidates.length, groups: optimalGroups, proposals };
}

export function listMatchProposalsForUser(db, userId) {
  const now = Date.now();
  // Expire stale proposals first
  db.prepare("UPDATE match_proposals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?").run(now);

  const proposalRows = db
    .prepare(
      `SELECT DISTINCT mp.*
       FROM match_proposals mp
       JOIN match_proposal_members mpm ON mpm.proposal_id = mp.id
       WHERE mpm.user_id = ?
       ORDER BY mp.id DESC
       LIMIT 50`
    )
    .all(userId);

  if (proposalRows.length === 0) return [];

  const ids = proposalRows.map((p) => p.id);
  const ph = ids.map(() => '?').join(',');
  const memberRows = db
    .prepare(
      `SELECT mpm.*, u.name AS user_name, r.source, r.destination
       FROM match_proposal_members mpm
       JOIN users u ON u.id = mpm.user_id
       JOIN rides r ON r.id = mpm.ride_id
       WHERE mpm.proposal_id IN (${ph})`
    )
    .all(...ids);

  const memberMap = new Map();
  for (const m of memberRows) {
    if (!memberMap.has(m.proposal_id)) memberMap.set(m.proposal_id, []);
    memberMap.get(m.proposal_id).push({
      rideId: m.ride_id,
      userId: m.user_id,
      name: m.user_name,
      source: m.source,
      destination: m.destination,
      decision: m.decision,
      quotedFare: m.quoted_fare,
      decidedAt: m.decided_at,
    });
  }

  return proposalRows.map((p) => ({
    id: p.id,
    proposalRef: p.proposal_ref,
    rideId: p.ride_id,
    groupSize: p.group_size,
    score: p.score,
    scoreBreakdown: JSON.parse(p.score_breakdown_json || '{}'),
    fareBreakdown: JSON.parse(p.fare_breakdown_json || '{}'),
    detourKm: p.detour_km,
    waitMinutes: p.wait_minutes,
    status: p.status,
    expiresAt: p.expires_at,
    createdAt: p.created_at,
    members: memberMap.get(p.id) || [],
  }));
}

/**
 * Concurrency-safe proposal response (accept/reject) using BEGIN IMMEDIATE transaction.
 * Prevents duplicate confirmations, double-booking, and race conditions.
 */
export function respondToProposal(db, proposalId, userId, decision) {
  if (decision !== 'accept' && decision !== 'reject') {
    throw Errors.badRequest('Decision must be accept or reject.', 'VALIDATION_ERROR');
  }

  return withTransaction(db, () => {
    const now = Date.now();
    const proposal = db.prepare('SELECT * FROM match_proposals WHERE id = ?').get(proposalId);
    if (!proposal) throw Errors.notFound('Match proposal not found.');
    if (proposal.status === 'expired' || proposal.expires_at <= now) {
      db.prepare("UPDATE match_proposals SET status = 'expired' WHERE id = ?").run(proposalId);
      throw Errors.conflict('This match proposal has expired.', 'PROPOSAL_EXPIRED');
    }
    if (proposal.status === 'rejected') {
      throw Errors.conflict('This match proposal was already rejected.', 'PROPOSAL_CLOSED');
    }

    const myMember = db
      .prepare('SELECT * FROM match_proposal_members WHERE proposal_id = ? AND user_id = ?')
      .get(proposalId, userId);
    if (!myMember) {
      throw Errors.forbidden('You are not part of this match proposal.');
    }

    // Idempotent if already set to same decision
    if (myMember.decision === (decision === 'accept' ? 'accepted' : 'rejected')) {
      return { proposalId, status: proposal.status, decision: myMember.decision, idempotent: true, confirmed: proposal.status === 'confirmed' };
    }

    if (decision === 'reject') {
      db.prepare("UPDATE match_proposal_members SET decision = 'rejected', decided_at = ? WHERE proposal_id = ? AND user_id = ?").run(
        now,
        proposalId,
        userId
      );
      db.prepare("UPDATE match_proposals SET status = 'rejected' WHERE id = ?").run(proposalId);
      return { proposalId, status: 'rejected', decision: 'rejected', confirmed: false };
    }

    // Ensure user is not already confirmed in another active ride
    const activeConfirmed = db
      .prepare(
        `SELECT r.id
         FROM ride_members rm
         JOIN rides r ON r.id = rm.ride_id
         WHERE rm.user_id = ?
           AND rm.status = 'accepted'
           AND r.lifecycle_state IN ('CONFIRMED', 'READY', 'IN_PROGRESS')
           AND r.id != ?
         LIMIT 1`
      )
      .get(userId, proposal.ride_id);
    if (activeConfirmed) {
      throw Errors.conflict(
        'You are already confirmed in another active ride.',
        'USER_ALREADY_IN_ACTIVE_RIDE'
      );
    }

    db.prepare("UPDATE match_proposal_members SET decision = 'accepted', decided_at = ? WHERE proposal_id = ? AND user_id = ?").run(
      now,
      proposalId,
      userId
    );

    const allMembers = db
      .prepare('SELECT * FROM match_proposal_members WHERE proposal_id = ?')
      .all(proposalId);
    const allAccepted = allMembers.every((m) => m.decision === 'accepted');

    if (!allAccepted) {
      return {
        proposalId,
        status: 'pending',
        decision: 'accepted',
        confirmed: false,
        acceptedCount: allMembers.filter((m) => m.decision === 'accepted').length,
        totalMembers: allMembers.length,
        memberUserIds: allMembers.map((m) => m.user_id),
      };
    }

    // Atomically confirm the group onto the anchor ride
    const anchorRideId = proposal.ride_id;
    const anchorRide = db.prepare('SELECT * FROM rides WHERE id = ?').get(anchorRideId);
    if (!anchorRide) throw Errors.notFound('Anchor ride not found.');

    if (allMembers.length > anchorRide.max_fellows) {
      throw Errors.conflict('Group size exceeds auto passenger capacity.', 'CAPACITY_EXCEEDED');
    }

    const upsertMember = db.prepare(
      `INSERT INTO ride_members (ride_id, user_id, status, agreed_fare, fare_confirmed)
       VALUES (?, ?, 'accepted', ?, 1)
       ON CONFLICT(ride_id, user_id)
       DO UPDATE SET status = 'accepted', agreed_fare = excluded.agreed_fare, fare_confirmed = 1`
    );

    for (const m of allMembers) {
      upsertMember.run(anchorRideId, m.user_id, m.quoted_fare);
    }

    db.prepare("UPDATE match_proposals SET status = 'confirmed' WHERE id = ?").run(proposalId);
    const transitioned = transitionRideState(db, {
      rideId: anchorRideId,
      toState: RIDE_STATES.CONFIRMED,
      actorId: userId,
      eventType: 'GROUP_CONFIRMED',
      payload: { proposalId, groupSize: allMembers.length },
    });

    recordRideEvent(db, {
      rideId: anchorRideId,
      actorId: userId,
      eventType: 'RIDE_PIN_GENERATED',
      fromState: transitioned.fromState,
      toState: transitioned.toState,
    });

    return {
      proposalId,
      status: 'confirmed',
      decision: 'accepted',
      confirmed: true,
      rideId: anchorRideId,
      rideRef: transitioned.rideRef,
      memberUserIds: allMembers.map((m) => m.user_id),
    };
  });
}
