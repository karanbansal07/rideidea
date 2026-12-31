import {
  buildClearSessionCookie,
  buildSessionCookie,
  createPhoneVerificationCode,
  createSession,
  getAuthUser,
  hashPasswordAsync,
  revokeSession,
  verifyPasswordAsync,
  verifyPhoneCode,
} from '../auth.js';
import { Errors } from '../errors.js';
import { readJsonBody, sendV1Success } from '../http.js';
import {
  parseDurationMinutes,
  parseEstimatedFare,
  parseMaxFellows,
  parseOptionalCoords,
  parsePagination,
  parsePositiveInt,
  parseTimestampMs,
  sanitizeString,
  validateIdentifier,
} from '../validation.js';
import { DOMAIN_EVENTS } from '../realtime.js';
import {
  closeRide,
  createRide,
  decideFareAgreement,
  formatRide,
  getActiveRides,
  getRideRowWithCreator,
  getUserRatingStats,
  leaveRide,
  requestToJoinRide,
  respondToJoinRequest,
} from '../services/rides.js';
import {
  findMatchesForRide,
  listMatchProposalsForUser,
  respondToProposal,
} from '../services/matching.js';
import { RIDE_STATES, getRideEvents, transitionRideState } from '../services/lifecycle.js';
import { calculateFareSplit, estimateTotalFare } from '../services/fare.js';
import { getRoomMessages, listPrivateChatsForUser, sendRoomMessage } from '../services/chat.js';
import {
  addEmergencyContact,
  blockUser,
  buildShareableRideSummary,
  createSafetyReport,
  deleteEmergencyContact,
  listBlockedUsers,
  listEmergencyContacts,
  unblockUser,
} from '../services/safety.js';

function getIdempotencyRecord(db, key, userId, route) {
  if (!key) return null;
  const row = db
    .prepare('SELECT status_code, response_json, expires_at FROM idempotency_keys WHERE key = ? AND user_id = ? AND route = ?')
    .get(key, userId, route);
  if (!row || row.expires_at <= Date.now()) return null;
  try {
    return { statusCode: row.status_code, data: JSON.parse(row.response_json) };
  } catch {
    return null;
  }
}

function saveIdempotencyRecord(db, key, userId, route, statusCode, data, ttlMs = 24 * 3600_000) {
  if (!key) return;
  const now = Date.now();
  db.prepare(
    `INSERT OR REPLACE INTO idempotency_keys (key, user_id, route, status_code, response_json, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(key, userId, route, statusCode, JSON.stringify(data), now + ttlMs, now);
}

/**
 * Handles all /api/v1/* routes with standardized { success, data, error, meta } responses.
 * Returns true if the route was handled, false if not matched.
 */
export async function handleV1Request({ req, res, url, pathname, method, db, hub, config, logger }) {
  const sendOk = (status, data, opts = {}) => sendV1Success(res, status, data, { ...opts, config });

  // --- Auth ---
  if (pathname === '/api/v1/auth/register' && method === 'POST') {
    const body = await readJsonBody(req, config.http.maxBodyBytes);
    const name = sanitizeString(body.name, 80);
    const identifier = validateIdentifier(body.identifier);
    const password = String(body.password || '');

    if (name.length < 2) {
      throw Errors.badRequest('Name must be at least 2 characters.', 'VALIDATION_ERROR');
    }
    if (password.length < config.auth.minPasswordLength) {
      throw Errors.badRequest(
        `Password must be at least ${config.auth.minPasswordLength} characters.`,
        'WEAK_PASSWORD'
      );
    }

    const existing = db.prepare('SELECT id FROM users WHERE identifier = ?').get(identifier);
    if (existing) {
      throw Errors.conflict('An account with this email or phone already exists.', 'ACCOUNT_EXISTS');
    }

    const passwordHash = await hashPasswordAsync(password, config.auth);
    const result = db
      .prepare('INSERT INTO users (name, identifier, password_hash) VALUES (?, ?, ?)')
      .run(name, identifier, passwordHash);

    const userId = Number(result.lastInsertRowid);
    const session = createSession(db, userId, config.auth.sessionTtlMs);
    logger.info('user_registered', { userId });

    sendOk(
      201,
      {
        user: { id: userId, name, identifier, phoneVerified: false, ratingAvg: null, ratingCount: 0 },
        token: session.token,
        expiresAt: session.expiresAt,
      },
      { headers: { 'Set-Cookie': buildSessionCookie(session.token, { ttlMs: config.auth.sessionTtlMs, secure: config.secureCookies }) } }
    );
    return true;
  }

  if (pathname === '/api/v1/auth/login' && method === 'POST') {
    const body = await readJsonBody(req, config.http.maxBodyBytes);
    const identifier = sanitizeString(body.identifier, 120).toLowerCase();
    const password = String(body.password || '');

    const user = db
      .prepare('SELECT id, name, identifier, phone_verified, password_hash FROM users WHERE identifier = ?')
      .get(identifier);

    const valid = user ? await verifyPasswordAsync(password, user.password_hash) : false;
    if (!user || !valid) {
      throw Errors.unauthorized('Invalid email/phone or password.', 'INVALID_CREDENTIALS');
    }

    const session = createSession(db, user.id, config.auth.sessionTtlMs);
    const rating = getUserRatingStats(db, user.id);
    logger.info('user_logged_in', { userId: user.id });

    sendOk(
      200,
      {
        user: {
          id: user.id,
          name: user.name,
          identifier: user.identifier,
          phoneVerified: Boolean(user.phone_verified),
          ...rating,
        },
        token: session.token,
        expiresAt: session.expiresAt,
      },
      { headers: { 'Set-Cookie': buildSessionCookie(session.token, { ttlMs: config.auth.sessionTtlMs, secure: config.secureCookies }) } }
    );
    return true;
  }

  if (pathname === '/api/v1/auth/logout' && method === 'POST') {
    const user = getAuthUser(req, db, url, { allowQueryToken: false });
    if (user?.token) {
      revokeSession(db, user.token);
    }
    sendOk(200, { loggedOut: true }, { headers: { 'Set-Cookie': buildClearSessionCookie({ secure: config.secureCookies }) } });
    return true;
  }

  // --- Protected v1 routes ---
  const user = getAuthUser(req, db, url, { allowQueryToken: false });
  if (!user) {
    throw Errors.unauthorized('Authentication required.');
  }

  if (pathname === '/api/v1/auth/me' && method === 'GET') {
    const rating = getUserRatingStats(db, user.id);
    sendOk(200, {
      user: {
        id: user.id,
        name: user.name,
        identifier: user.identifier,
        phoneVerified: user.phoneVerified,
        ...rating,
      },
    });
    return true;
  }

  // Phone verification architecture
  if (pathname === '/api/v1/auth/phone/request-otp' && method === 'POST') {
    const body = await readJsonBody(req, config.http.maxBodyBytes);
    const phone = sanitizeString(body.phone, 20);
    if (!/^\+?\d{7,15}$/.test(phone.replace(/[^\d+]/g, ''))) {
      throw Errors.badRequest('Enter a valid phone number.', 'VALIDATION_ERROR');
    }
    const { expiresAt } = createPhoneVerificationCode(db, user.id, phone);
    logger.info('phone_otp_requested', { userId: user.id });
    sendOk(200, { phone, sent: true, expiresAt });
    return true;
  }

  if (pathname === '/api/v1/auth/phone/verify-otp' && method === 'POST') {
    const body = await readJsonBody(req, config.http.maxBodyBytes);
    const phone = sanitizeString(body.phone, 20);
    const otp = sanitizeString(body.otp, 10);
    const check = verifyPhoneCode(db, user.id, phone, otp);
    if (!check.ok) {
      throw Errors.badRequest(`OTP verification failed: ${check.reason}`, check.reason);
    }
    sendOk(200, { phone, verified: true });
    return true;
  }

  // --- Rides ---
  if (pathname === '/api/v1/rides' && method === 'GET') {
    const { page, limit } = parsePagination(url.searchParams);
    const sourceFilter = sanitizeString(url.searchParams.get('source') || '', 120);
    const destinationFilter = sanitizeString(url.searchParams.get('destination') || '', 120);
    const statusFilter = sanitizeString(url.searchParams.get('status') || 'open', 20);
    const allowedStatuses = new Set(['open', 'full', 'closed', 'all', 'mine']);
    const effectiveStatus = allowedStatuses.has(statusFilter) ? statusFilter : 'open';

    const { rides, meta } = getActiveRides(db, user.id, {
      sourceFilter,
      destinationFilter,
      page,
      limit,
      statusFilter: effectiveStatus,
    });
    sendOk(200, { rides }, { meta });
    return true;
  }

  if (pathname === '/api/v1/rides/request' && method === 'POST') {
    const idemKey = sanitizeString(req.headers['idempotency-key'] || '', 128);
    if (idemKey) {
      const cached = getIdempotencyRecord(db, idemKey, user.id, 'POST:/api/v1/rides/request');
      if (cached) {
        sendOk(cached.statusCode, cached.data, { headers: { 'X-Idempotent-Replay': 'true' } });
        return true;
      }
    }

    const body = await readJsonBody(req, config.http.maxBodyBytes);
    const source = sanitizeString(body.source, 120);
    const destination = sanitizeString(body.destination, 120);
    if (source.length < 2 || destination.length < 2) {
      throw Errors.badRequest('Both pickup location (source) and destination are required.', 'VALIDATION_ERROR');
    }

    const pickup = parseOptionalCoords(body.pickupLat, body.pickupLng, 'pickup');
    const dest = parseOptionalCoords(body.destLat, body.destLng, 'destination');
    const maxFellows = parseMaxFellows(body.maxFellows, { strict: true });
    const estimatedFare = parseEstimatedFare(body.estimatedFare, {
      min: config.fare.minTotalFare,
      max: config.fare.maxTotalFare,
      strict: true,
    });
    const durationMinutes = parseDurationMinutes(body.durationMinutes);
    const departureTime = parseTimestampMs(body.departureTime, 'departureTime');
    const departureLabel = sanitizeString(body.departureLabel || 'Leaving Now', 40) || 'Leaving Now';
    const note = sanitizeString(body.note || '', 140);
    const splitMode = body.splitMode === 'distance' ? 'distance' : 'equal';

    const ride = createRide(
      db,
      user.id,
      {
        source,
        destination,
        departureLabel,
        departureTime,
        maxFellows,
        estimatedFare,
        note,
        durationMinutes,
        pickupLat: pickup.lat,
        pickupLng: pickup.lng,
        destLat: dest.lat,
        destLng: dest.lng,
        splitMode,
      },
      config
    );

    const matchResult = findMatchesForRide(db, ride.id, config, {
      userId: user.id,
      persist: true,
      maxProposals: 3,
    });

    const payload = { ride: formatRide(db, getRideRowWithCreator(db, ride.id), user.id), matches: matchResult.proposals };
    saveIdempotencyRecord(db, idemKey, user.id, 'POST:/api/v1/rides/request', 201, payload);

    hub.broadcast(DOMAIN_EVENTS.RIDE_REQUEST_CREATED, { rideId: ride.id });
    hub.broadcast('rides_updated', { rideId: ride.id });
    if (matchResult.proposals.length > 0) {
      for (const p of matchResult.proposals) {
        hub.sendToUsers(
          p.members.map((m) => m.creatorId),
          DOMAIN_EVENTS.MATCH_FOUND,
          { proposalId: p.id, proposalRef: p.proposalRef, rideId: ride.id, score: p.score }
        );
      }
    }

    sendOk(201, payload);
    return true;
  }

  // Fare estimation helper
  if (pathname === '/api/v1/fare/estimate' && method === 'POST') {
    const body = await readJsonBody(req, config.http.maxBodyBytes);
    const distanceKm = Number(body.distanceKm || 0);
    const waitingMinutes = Number(body.waitingMinutes || 0);
    const extraCharges = Number(body.extraCharges || 0);
    const passengers = Array.isArray(body.passengers) ? body.passengers : [{ userId: user.id, distanceKm }];
    const est = estimateTotalFare({ distanceKm, waitingMinutes, extraCharges, config: config.fare });
    const split = calculateFareSplit({
      totalFare: body.totalFare ?? est.totalFare,
      passengers,
      mode: body.mode === 'distance' ? 'distance' : 'equal',
      waitingMinutes,
      extraCharges,
      minimumShare: Number(body.minimumShare || 0),
      currency: config.fare.currency,
      fareConfig: config.fare,
    });
    sendOk(200, { estimate: est, split });
    return true;
  }

  // Fare agreement confirmation / decline
  const agreementMatch = pathname.match(/^\/api\/v1\/fare-agreements\/(\d+)\/(accept|decline)$/);
  if (agreementMatch && method === 'POST') {
    const agreementId = parsePositiveInt(agreementMatch[1], 'agreementId');
    const accept = agreementMatch[2] === 'accept';
    const result = decideFareAgreement(db, agreementId, user.id, accept);
    hub.broadcast(DOMAIN_EVENTS.FARE_UPDATED, { rideId: result.rideId, status: result.status });
    hub.broadcast('rides_updated', { rideId: result.rideId });
    sendOk(200, result);
    return true;
  }

  // Ride detail & history
  const rideIdMatch = pathname.match(/^\/api\/v1\/rides\/(\d+)$/);
  if (rideIdMatch && method === 'GET') {
    const rideId = parsePositiveInt(rideIdMatch[1], 'rideId');
    const row = getRideRowWithCreator(db, rideId);
    if (!row) throw Errors.notFound('Ride not found.');
    const events = getRideEvents(db, rideId);
    sendOk(200, { ride: formatRide(db, row, user.id), events });
    return true;
  }

  const rideStatusMatch = pathname.match(/^\/api\/v1\/rides\/(\d+)\/status$/);
  if (rideStatusMatch && method === 'GET') {
    const rideId = parsePositiveInt(rideStatusMatch[1], 'rideId');
    const row = getRideRowWithCreator(db, rideId);
    if (!row) throw Errors.notFound('Ride not found.');
    sendOk(200, {
      rideId: row.id,
      rideRef: row.ride_ref,
      status: row.status,
      lifecycleState: row.lifecycle_state,
      events: getRideEvents(db, rideId, { limit: 25 }),
    });
    return true;
  }

  const rideShareMatch = pathname.match(/^\/api\/v1\/rides\/(\d+)\/share$/);
  if (rideShareMatch && method === 'GET') {
    const rideId = parsePositiveInt(rideShareMatch[1], 'rideId');
    const summary = buildShareableRideSummary(db, rideId, user.id);
    sendOk(200, { summary });
    return true;
  }

  const rideActionMatch = pathname.match(/^\/api\/v1\/rides\/(\d+)\/(join|respond|confirm|start|complete|cancel)$/);
  if (rideActionMatch && method === 'POST') {
    const rideId = parsePositiveInt(rideActionMatch[1], 'rideId');
    const action = rideActionMatch[2];

    if (action === 'join') {
      const resData = requestToJoinRide(db, rideId, user.id);
      if (resData.created) {
        hub.sendToUsers([resData.creatorId, user.id], 'chats_updated', { rideId, passengerId: user.id });
      }
      hub.broadcast('rides_updated', { rideId });
      sendOk(200, { ride: resData.ride });
      return true;
    }

    if (action === 'respond') {
      const body = await readJsonBody(req, config.http.maxBodyBytes);
      const passengerId = parsePositiveInt(body.passengerId, 'passengerId');
      const decision = body.decision === 'accept' ? 'accept' : body.decision === 'reject' ? 'reject' : null;
      if (!decision) throw Errors.badRequest('decision must be accept or reject.');
      const result = respondToJoinRequest(db, rideId, user.id, passengerId, decision);
      hub.broadcast('rides_updated', { rideId, autoDeleted: result.autoDeleted });
      if (decision === 'accept') {
        hub.sendToUsers([result.creatorId, passengerId], DOMAIN_EVENTS.PASSENGER_JOINED, { rideId, passengerId });
      }
      hub.sendToUsers([result.creatorId, passengerId], 'chats_updated', { rideId, passengerId });
      sendOk(200, { ride: result.ride, autoDeleted: result.autoDeleted });
      return true;
    }

    if (action === 'cancel') {
      const row = getRideRowWithCreator(db, rideId);
      if (!row) throw Errors.notFound('Ride not found.');
      if (row.creator_id === user.id) {
        const result = closeRide(db, rideId, user.id);
        hub.sendToUsers(result.memberUserIds, DOMAIN_EVENTS.RIDE_CANCELLED, { rideId });
        hub.broadcast('rides_updated', { rideId });
        sendOk(200, { ok: true, rideId, lifecycleState: RIDE_STATES.CANCELLED });
      } else {
        const result = leaveRide(db, rideId, user.id, config.fare);
        hub.sendToUsers([result.creatorId, user.id], DOMAIN_EVENTS.PASSENGER_LEFT, { rideId, userId: user.id });
        if (result.fareUpdate?.requiresAnyConfirmation) {
          hub.sendToUsers(result.remainingUserIds, DOMAIN_EVENTS.FARE_UPDATED, { rideId, fareUpdate: result.fareUpdate });
        }
        hub.broadcast('rides_updated', { rideId });
        sendOk(200, { ok: true, rideId, remaining: result.remaining, fareUpdate: result.fareUpdate });
      }
      return true;
    }

    // Lifecycle transitions (confirm / start / complete) - creator only
    const row = getRideRowWithCreator(db, rideId);
    if (!row) throw Errors.notFound('Ride not found.');
    if (row.creator_id !== user.id) {
      throw Errors.forbidden(`Only the ride creator can ${action} this ride.`);
    }

    const targetMap = {
      confirm: RIDE_STATES.CONFIRMED,
      start: RIDE_STATES.IN_PROGRESS,
      complete: RIDE_STATES.COMPLETED,
    };
    const eventMap = {
      confirm: DOMAIN_EVENTS.RIDE_CONFIRMED,
      start: DOMAIN_EVENTS.RIDE_STARTED,
      complete: DOMAIN_EVENTS.RIDE_COMPLETED,
    };

    const tr = transitionRideState(db, {
      rideId,
      toState: targetMap[action],
      actorId: user.id,
      eventType: eventMap[action],
    });
    const updated = formatRide(db, getRideRowWithCreator(db, rideId), user.id);
    const members = updated.members.map((m) => m.id);
    hub.sendToUsers(members, eventMap[action], { rideId, rideRef: tr.rideRef, lifecycleState: tr.toState });
    hub.broadcast('rides_updated', { rideId });
    sendOk(200, { ride: updated, transition: tr });
    return true;
  }

  // --- Matching ---
  if (pathname === '/api/v1/matches' && method === 'GET') {
    const rideIdParam = url.searchParams.get('rideId');
    if (rideIdParam) {
      const rideId = parsePositiveInt(rideIdParam, 'rideId');
      const result = findMatchesForRide(db, rideId, config, { userId: user.id, persist: url.searchParams.get('persist') === 'true' });
      sendOk(200, result);
      return true;
    }
    const proposals = listMatchProposalsForUser(db, user.id);
    sendOk(200, { proposals });
    return true;
  }

  const matchAction = pathname.match(/^\/api\/v1\/matches\/(\d+)\/(accept|reject)$/);
  if (matchAction && method === 'POST') {
    const proposalId = parsePositiveInt(matchAction[1], 'proposalId');
    const decision = matchAction[2];
    const result = respondToProposal(db, proposalId, user.id, decision);
    if (result.confirmed && result.memberUserIds) {
      hub.sendToUsers(result.memberUserIds, DOMAIN_EVENTS.RIDE_CONFIRMED, {
        proposalId,
        rideId: result.rideId,
        rideRef: result.rideRef,
      });
      hub.broadcast('rides_updated', { rideId: result.rideId });
    }
    sendOk(200, result);
    return true;
  }

  // --- Chats & Messages ---
  if (pathname === '/api/v1/chats' && method === 'GET') {
    sendOk(200, { chats: listPrivateChatsForUser(db, user.id) });
    return true;
  }
  if (pathname === '/api/v1/messages' && method === 'GET') {
    const roomKey = String(url.searchParams.get('room') || '');
    const messages = getRoomMessages(db, roomKey, user.id);
    sendOk(200, { roomKey, messages });
    return true;
  }
  if (pathname === '/api/v1/messages' && method === 'POST') {
    const body = await readJsonBody(req, config.http.maxBodyBytes);
    const { message, recipients } = sendRoomMessage(db, body.roomKey, user, body.text);
    hub.sendToUsers(recipients, 'message_created', { roomKey: message.roomKey, message });
    hub.sendToUsers(recipients, 'chats_updated', { roomKey: message.roomKey });
    sendOk(201, { message });
    return true;
  }

  // --- Safety ---
  if (pathname === '/api/v1/safety/reports' && method === 'POST') {
    const body = await readJsonBody(req, config.http.maxBodyBytes);
    const report = createSafetyReport(db, {
      reporterId: user.id,
      reportedUserId: parsePositiveInt(body.reportedUserId, 'reportedUserId'),
      rideId: body.rideId ? parsePositiveInt(body.rideId, 'rideId') : null,
      category: sanitizeString(body.category || 'other', 30),
      description: body.description,
    });
    logger.warn('safety_report_created', { reportId: report.id, reporterId: user.id, category: report.category });
    sendOk(201, { report });
    return true;
  }

  if (pathname === '/api/v1/safety/blocks' && method === 'GET') {
    sendOk(200, { blocked: listBlockedUsers(db, user.id) });
    return true;
  }
  if (pathname === '/api/v1/safety/blocks' && method === 'POST') {
    const body = await readJsonBody(req, config.http.maxBodyBytes);
    const blocked = blockUser(db, user.id, parsePositiveInt(body.blockedUserId, 'blockedUserId'), body.reason);
    sendOk(201, { blocked });
    return true;
  }
  const unblockMatch = pathname.match(/^\/api\/v1\/safety\/blocks\/(\d+)$/);
  if (unblockMatch && method === 'DELETE') {
    const resData = unblockUser(db, user.id, parsePositiveInt(unblockMatch[1], 'userId'));
    sendOk(200, resData);
    return true;
  }

  if (pathname === '/api/v1/safety/emergency-contacts' && method === 'GET') {
    sendOk(200, { contacts: listEmergencyContacts(db, user.id) });
    return true;
  }
  if (pathname === '/api/v1/safety/emergency-contacts' && method === 'POST') {
    const body = await readJsonBody(req, config.http.maxBodyBytes);
    const contact = addEmergencyContact(db, user.id, body);
    sendOk(201, { contact });
    return true;
  }
  const ecDeleteMatch = pathname.match(/^\/api\/v1\/safety\/emergency-contacts\/(\d+)$/);
  if (ecDeleteMatch && method === 'DELETE') {
    const resData = deleteEmergencyContact(db, user.id, parsePositiveInt(ecDeleteMatch[1], 'contactId'));
    sendOk(200, resData);
    return true;
  }

  return false;
}
