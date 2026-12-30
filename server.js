import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/config.js';
import { createLogger } from './src/logger.js';
import { AppError, Errors } from './src/errors.js';
import { getSchemaVersion, initDatabase } from './src/db.js';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  cleanupExpiredSessions,
  createSession,
  getAuthUser,
  hashPasswordAsync,
  revokeSession,
  verifyPasswordAsync,
} from './src/auth.js';
import {
  RateLimiter,
  getClientIp,
  readJsonBody,
  sendJson,
  sendV1Error,
  serveStaticFile,
  verifyCsrf,
} from './src/http.js';
import {
  parseDurationMinutes,
  parseEstimatedFare,
  parseMaxFellows,
  parseOptionalCoords,
  parsePositiveInt,
  sanitizeString,
} from './src/validation.js';
import { DOMAIN_EVENTS, RealtimeHub } from './src/realtime.js';
import {
  closeExpiredRides,
  closeRide,
  createRide,
  getActiveRides,
  getUserRatingStats,
  leaveRide,
  requestToJoinRide,
  respondToJoinRequest,
} from './src/services/rides.js';
import { getRoomMessages, listPrivateChatsForUser, sendRoomMessage } from './src/services/chat.js';
import { handleV1Request } from './src/routes/v1.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createApp(options = {}) {
  const config = loadConfig({
    ...options,
    dbPath: options.dbPath || process.env.DB_PATH || path.join(__dirname, 'data', 'autoshare.db'),
  });
  const logger = createLogger(config.logLevel);
  const db = initDatabase(config.dbPath, {
    seedDemoData: config.seedDemoData,
    busyTimeoutMs: config.jobs.dbBusyTimeoutMs,
  });
  const hub = new RealtimeHub();
  const rateLimiter = new RateLimiter({
    windowMs: config.rateLimit.windowMs,
    maxRequests: config.rateLimit.maxRequests,
  });

  // Bounded background sweep for expired rides, sessions, and idempotency keys
  const cleanupTimer = setInterval(() => {
    try {
      const expiredRides = closeExpiredRides(db);
      const expiredSessions = cleanupExpiredSessions(db);
      db.prepare('DELETE FROM idempotency_keys WHERE expires_at <= ?').run(Date.now());
      if (expiredRides > 0 || expiredSessions > 0) {
        logger.debug('background_cleanup', { expiredRides, expiredSessions });
      }
    } catch (err) {
      logger.error('background_cleanup_failed', { err });
    }
  }, config.jobs.cleanupIntervalMs);
  cleanupTimer.unref?.();

  let shuttingDown = false;

  const server = http.createServer(async (req, res) => {
    const startMs = Date.now();
    let url;
    try {
      const host = String(req.headers.host || 'localhost').replace(/[^\w.:-]/g, '') || 'localhost';
      url = new URL(req.url || '/', `http://${host}`);
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL.' }, {}, config);
      return;
    }

    const pathname = url.pathname;
    const method = req.method || 'GET';
    const isV1 = pathname.startsWith('/api/v1/');

    const sendError = (status, code, message, details = null, headers = {}) => {
      if (isV1) {
        sendV1Error(res, status, code, message, { details, headers, config });
      } else {
        sendJson(res, status, { error: message }, headers, config);
      }
    };

    try {
      // --- Health & Readiness endpoints ---
      if (pathname === '/health' && method === 'GET') {
        sendJson(
          res,
          200,
          {
            status: 'ok',
            uptimeSeconds: Math.floor(process.uptime()),
            connections: hub.connectionCount,
            timestamp: new Date().toISOString(),
          },
          {},
          config
        );
        return;
      }

      if (pathname === '/ready' && method === 'GET') {
        if (shuttingDown) {
          sendJson(res, 503, { status: 'shutting_down' }, {}, config);
          return;
        }
        try {
          db.prepare('SELECT 1').get();
          sendJson(
            res,
            200,
            { status: 'ready', schemaVersion: getSchemaVersion(db), timestamp: new Date().toISOString() },
            {},
            config
          );
        } catch (err) {
          logger.error('readiness_check_failed', { err });
          sendJson(res, 503, { status: 'not_ready' }, {}, config);
        }
        return;
      }

      // --- API Security Middleware (CSRF + Rate Limiting) ---
      if (pathname.startsWith('/api/')) {
        verifyCsrf(req, config);

        if (config.rateLimit.enabled && pathname !== '/api/events') {
          const ip = getClientIp(req, config.trustProxy);
          const isAuthRoute = pathname.startsWith('/api/auth/') || pathname.startsWith('/api/v1/auth/');
          const limit = isAuthRoute ? config.rateLimit.authMaxRequests : config.rateLimit.maxRequests;
          const bucketKey = `${ip}:${isAuthRoute ? 'auth' : 'api'}`;
          const rl = rateLimiter.check(bucketKey, limit);
          if (!rl.allowed) {
            const retryAfter = Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000));
            sendError(429, 'RATE_LIMITED', 'Too many requests. Please try again later.', null, {
              'Retry-After': String(retryAfter),
            });
            return;
          }
        }
      }

      // --- Versioned API v1 ---
      if (isV1) {
        const handled = await handleV1Request({ req, res, url, pathname, method, db, hub, config, logger });
        if (!handled) {
          sendError(404, 'NOT_FOUND', 'API v1 route not found.');
        }
        return;
      }

      // --- Legacy Auth routes (/api/auth/*) preserved for full backward compatibility ---
      if (pathname === '/api/auth/register' && method === 'POST') {
        const body = await readJsonBody(req, config.http.maxBodyBytes);
        const name = sanitizeString(body.name, 80);
        const identifier = sanitizeString(body.identifier, 120).toLowerCase();
        const password = String(body.password || '');

        if (name.length < 2 || identifier.length < 3 || password.length < config.auth.minPasswordLength) {
          sendJson(
            res,
            400,
            {
              error: `Please enter your name (2+ chars), email/phone (3+ chars), and password (${config.auth.minPasswordLength}+ chars).`,
            },
            {},
            config
          );
          return;
        }

        const existing = db.prepare('SELECT id FROM users WHERE identifier = ?').get(identifier);
        if (existing) {
          sendJson(res, 409, { error: 'An account with this email or phone already exists. Please log in.' }, {}, config);
          return;
        }

        const passwordHash = await hashPasswordAsync(password, config.auth);
        const result = db
          .prepare('INSERT INTO users (name, identifier, password_hash) VALUES (?, ?, ?)')
          .run(name, identifier, passwordHash);

        const userId = Number(result.lastInsertRowid);
        const session = createSession(db, userId, config.auth.sessionTtlMs);
        logger.info('user_registered', { userId });

        sendJson(
          res,
          201,
          { user: { id: userId, name, identifier, ratingAvg: null, ratingCount: 0 }, token: session.token },
          { 'Set-Cookie': buildSessionCookie(session.token, { ttlMs: config.auth.sessionTtlMs, secure: config.secureCookies }) },
          config
        );
        return;
      }

      if (pathname === '/api/auth/login' && method === 'POST') {
        const body = await readJsonBody(req, config.http.maxBodyBytes);
        const identifier = sanitizeString(body.identifier, 120).toLowerCase();
        const password = String(body.password || '');

        const user = db
          .prepare('SELECT id, name, identifier, password_hash FROM users WHERE identifier = ?')
          .get(identifier);

        const valid = user ? await verifyPasswordAsync(password, user.password_hash) : false;
        if (!user || !valid) {
          sendJson(res, 401, { error: 'Invalid email/phone or password.' }, {}, config);
          return;
        }

        const session = createSession(db, user.id, config.auth.sessionTtlMs);
        const rating = getUserRatingStats(db, user.id);
        logger.info('user_logged_in', { userId: user.id });

        sendJson(
          res,
          200,
          { user: { id: user.id, name: user.name, identifier: user.identifier, ...rating }, token: session.token },
          { 'Set-Cookie': buildSessionCookie(session.token, { ttlMs: config.auth.sessionTtlMs, secure: config.secureCookies }) },
          config
        );
        return;
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        const user = getAuthUser(req, db, url);
        if (user?.token) {
          revokeSession(db, user.token);
        }
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie({ secure: config.secureCookies }) }, config);
        return;
      }

      if (pathname === '/api/auth/me' && method === 'GET') {
        const user = getAuthUser(req, db, url);
        if (!user) {
          sendJson(res, 401, { error: 'Not authenticated' }, {}, config);
          return;
        }
        const rating = getUserRatingStats(db, user.id);
        sendJson(res, 200, { user: { id: user.id, name: user.name, identifier: user.identifier, ...rating } }, {}, config);
        return;
      }

      // --- Protected legacy API routes (/api/*) ---
      if (pathname.startsWith('/api/')) {
        const user = getAuthUser(req, db, url);
        if (!user) {
          sendJson(res, 401, { error: 'Please log in first.' }, {}, config);
          return;
        }

        if (pathname === '/api/events' && method === 'GET') {
          hub.addClient(res, user.id);
          return;
        }

        if (pathname === '/api/rides' && method === 'GET') {
          const source = url.searchParams.get('source') || '';
          const destination = url.searchParams.get('destination') || '';
          const { rides } = getActiveRides(db, user.id, { sourceFilter: source, destinationFilter: destination });
          sendJson(res, 200, { rides }, {}, config);
          return;
        }

        if (pathname === '/api/rides' && method === 'POST') {
          const body = await readJsonBody(req, config.http.maxBodyBytes);
          const source = sanitizeString(body.source, 120);
          const destination = sanitizeString(body.destination, 120);
          const departureLabel = sanitizeString(body.departureLabel || 'Leaving Now', 40) || 'Leaving Now';
          const maxFellows = parseMaxFellows(body.maxFellows, { strict: false });
          const estimatedFare = parseEstimatedFare(body.estimatedFare, {
            min: config.fare.minTotalFare,
            max: config.fare.maxTotalFare,
            strict: false,
          });
          const note = sanitizeString(body.note || '', 140);
          const durationMinutes = parseDurationMinutes(body.durationMinutes);
          const pickup = parseOptionalCoords(body.pickupLat, body.pickupLng, 'pickup');
          const dest = parseOptionalCoords(body.destLat, body.destLng, 'destination');

          if (source.length < 2 || destination.length < 2) {
            sendJson(res, 400, { error: 'Both pickup location (From) and destination (To) are required.' }, {}, config);
            return;
          }

          const formatted = createRide(
            db,
            user.id,
            {
              source,
              destination,
              departureLabel,
              maxFellows,
              estimatedFare,
              note,
              durationMinutes,
              pickupLat: pickup.lat,
              pickupLng: pickup.lng,
              destLat: dest.lat,
              destLng: dest.lng,
            },
            config
          );

          hub.broadcast('rides_updated', { rideId: formatted.id });
          hub.broadcast(DOMAIN_EVENTS.RIDE_REQUEST_CREATED, { rideId: formatted.id });
          sendJson(res, 201, { ride: formatted }, {}, config);
          return;
        }

        const requestMatch = pathname.match(/^\/api\/rides\/(\d+)\/(?:request|join)$/);
        if (requestMatch && method === 'POST') {
          const rideId = parsePositiveInt(requestMatch[1], 'rideId');
          const result = requestToJoinRide(db, rideId, user.id);
          if (result.created) {
            hub.sendToUsers([result.creatorId, user.id], 'chats_updated', { rideId, passengerId: user.id });
          }
          hub.broadcast('rides_updated', { rideId });
          sendJson(res, 200, { ride: result.ride }, {}, config);
          return;
        }

        const respondMatch = pathname.match(/^\/api\/rides\/(\d+)\/respond$/);
        if (respondMatch && method === 'POST') {
          const rideId = parsePositiveInt(respondMatch[1], 'rideId');
          const body = await readJsonBody(req, config.http.maxBodyBytes);
          const passengerId = Number(body.passengerId);
          const decision = body.decision === 'accept' ? 'accept' : body.decision === 'reject' ? 'reject' : null;
          if (!Number.isInteger(passengerId) || !decision) {
            sendJson(res, 400, { error: 'Valid passengerId and decision (accept or reject) are required.' }, {}, config);
            return;
          }

          const result = respondToJoinRequest(db, rideId, user.id, passengerId, decision);
          hub.broadcast('rides_updated', { rideId, autoDeleted: result.autoDeleted });
          hub.sendToUsers([result.creatorId, passengerId], 'chats_updated', { rideId, passengerId });
          if (decision === 'accept') {
            hub.sendToUsers([result.creatorId, passengerId], DOMAIN_EVENTS.PASSENGER_JOINED, { rideId, passengerId });
          }
          sendJson(res, 200, { ride: result.ride, autoDeleted: result.autoDeleted }, {}, config);
          return;
        }

        const leaveMatch = pathname.match(/^\/api\/rides\/(\d+)\/leave$/);
        if (leaveMatch && method === 'POST') {
          const rideId = parsePositiveInt(leaveMatch[1], 'rideId');
          const result = leaveRide(db, rideId, user.id, config.fare);
          hub.broadcast('rides_updated', { rideId });
          hub.sendToUsers([result.creatorId, user.id], 'chats_updated', { rideId, passengerId: user.id });
          hub.sendToUsers([result.creatorId, user.id], DOMAIN_EVENTS.PASSENGER_LEFT, { rideId, userId: user.id });
          if (result.fareUpdate?.requiresAnyConfirmation) {
            hub.sendToUsers(result.remainingUserIds, DOMAIN_EVENTS.FARE_UPDATED, { rideId, fareUpdate: result.fareUpdate });
          }
          sendJson(res, 200, { ok: true, remaining: result.remaining, fareUpdate: result.fareUpdate }, {}, config);
          return;
        }

        const deleteMatch = pathname.match(/^\/api\/rides\/(\d+)$/);
        if (deleteMatch && method === 'DELETE') {
          const rideId = parsePositiveInt(deleteMatch[1], 'rideId');
          const result = closeRide(db, rideId, user.id);
          hub.broadcast('rides_updated', { rideId });
          hub.sendToUsers(result.memberUserIds, DOMAIN_EVENTS.RIDE_CANCELLED, { rideId });
          sendJson(res, 200, { ok: true }, {}, config);
          return;
        }

        if (pathname === '/api/ratings' && method === 'POST') {
          const body = await readJsonBody(req, config.http.maxBodyBytes);
          const rideId = Number(body.rideId);
          const ratedUserId = Number(body.ratedUserId);
          const score = Math.round(Number(body.score));
          const comment = sanitizeString(body.comment || '', 200);

          if (!Number.isInteger(rideId) || !Number.isInteger(ratedUserId) || !Number.isInteger(score) || score < 1 || score > 5) {
            sendJson(res, 400, { error: 'Valid rideId, ratedUserId, and score (1-5) are required.' }, {}, config);
            return;
          }
          if (ratedUserId === user.id) {
            sendJson(res, 400, { error: 'You cannot rate yourself.' }, {}, config);
            return;
          }

          const raterAccepted = db
            .prepare("SELECT 1 FROM ride_members WHERE ride_id = ? AND user_id = ? AND status = 'accepted'")
            .get(rideId, user.id);
          const targetAccepted = db
            .prepare("SELECT 1 FROM ride_members WHERE ride_id = ? AND user_id = ? AND status = 'accepted'")
            .get(rideId, ratedUserId);

          if (!raterAccepted || !targetAccepted) {
            sendJson(res, 403, { error: 'You can only rate accepted co-riders on the same ride.' }, {}, config);
            return;
          }

          db.prepare(
            `INSERT INTO ratings (ride_id, rater_id, rated_user_id, score, comment)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(ride_id, rater_id, rated_user_id)
             DO UPDATE SET score = excluded.score, comment = excluded.comment`
          ).run(rideId, user.id, ratedUserId, score, comment);

          const stats = getUserRatingStats(db, ratedUserId);
          hub.broadcast('rides_updated', { rideId });
          hub.sendToUsers([user.id, ratedUserId], 'chats_updated', { rideId });
          sendJson(res, 201, { ratedUserId, score, ...stats }, {}, config);
          return;
        }

        if (pathname === '/api/chats' && method === 'GET') {
          const chats = listPrivateChatsForUser(db, user.id);
          sendJson(res, 200, { chats }, {}, config);
          return;
        }

        if (pathname === '/api/messages' && method === 'GET') {
          const roomKey = String(url.searchParams.get('room') || '');
          const messages = getRoomMessages(db, roomKey, user.id);
          sendJson(res, 200, { roomKey, messages }, {}, config);
          return;
        }

        if (pathname === '/api/messages' && method === 'POST') {
          const body = await readJsonBody(req, config.http.maxBodyBytes);
          const { message, recipients } = sendRoomMessage(db, body.roomKey, user, body.text);
          hub.sendToUsers(recipients, 'message_created', { roomKey: message.roomKey, message });
          hub.sendToUsers(recipients, 'chats_updated', { roomKey: message.roomKey });
          sendJson(res, 201, { message }, {}, config);
          return;
        }

        sendJson(res, 404, { error: 'API route not found.' }, {}, config);
        return;
      }

      // --- Static files ---
      serveStaticFile(pathname, res, config.publicDir, config);
    } catch (err) {
      if (err instanceof AppError) {
        sendError(err.status, err.code, err.message, err.details);
        return;
      }
      logger.error('request_failed', { method, pathname, durationMs: Date.now() - startMs, err });
      sendError(500, 'INTERNAL_ERROR', 'Internal server error.');
    }
  });

  // HTTP Server timeouts for Slowloris / stuck socket protection
  server.requestTimeout = config.http.requestTimeoutMs;
  server.headersTimeout = config.http.headersTimeoutMs;
  server.keepAliveTimeout = config.http.keepAliveTimeoutMs;

  // Native WebSocket upgrade handler (/ws)
  server.on('upgrade', (req, socket) => {
    let url;
    try {
      const host = String(req.headers.host || 'localhost').replace(/[^\w.:-]/g, '') || 'localhost';
      url = new URL(req.url || '/', `http://${host}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const user = getAuthUser(req, db, url, { allowQueryToken: true });
    if (!user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    hub.handleWsUpgrade(req, socket, user);
  });

  function shutdown(signal = 'SIGTERM') {
    if (shuttingDown) return Promise.resolve();
    shuttingDown = true;
    logger.info('server_shutting_down', { signal });
    clearInterval(cleanupTimer);
    hub.closeAll();
    return new Promise((resolve) => {
      server.close(() => {
        try {
          db.close();
        } catch {
          // ignore
        }
        resolve();
      });
      // Force exit wait cap for safety
      setTimeout(resolve, 5000).unref?.();
    });
  }

  server.on('close', () => {
    clearInterval(cleanupTimer);
    hub.closeAll();
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  });

  return { server, db, hub, config, logger, shutdown };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const { server, config, logger, shutdown } = createApp();

  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled_rejection', { err: reason instanceof Error ? reason : new Error(String(reason)) });
  });
  process.on('uncaughtException', (err) => {
    logger.error('uncaught_exception', { err });
    shutdown('uncaughtException').finally(() => process.exit(1));
  });
  process.on('SIGTERM', () => shutdown('SIGTERM').finally(() => process.exit(0)));
  process.on('SIGINT', () => shutdown('SIGINT').finally(() => process.exit(0)));

  server.listen(config.port, config.host, () => {
    logger.info('server_started', {
      host: config.host,
      port: config.port,
      env: config.nodeEnv,
      url: `http://localhost:${config.port}`,
    });
  });
}
