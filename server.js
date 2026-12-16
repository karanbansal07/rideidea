import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDatabase } from './src/db.js';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  createSession,
  getAuthUser,
  hashPassword,
  verifyPassword,
} from './src/auth.js';
import { RealtimeHub } from './src/realtime.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, data, headers = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 64 * 1024) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function getUserRatingStats(db, userId) {
  const row = db
    .prepare('SELECT AVG(score) AS avg_score, COUNT(*) AS cnt FROM ratings WHERE rated_user_id = ?')
    .get(userId);
  const count = Number(row?.cnt || 0);
  const avg = count > 0 ? Math.round(Number(row.avg_score) * 10) / 10 : null;
  return { ratingAvg: avg, ratingCount: count };
}

function getRatingMapForUsers(db, userIds) {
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

function closeExpiredRides(db) {
  db.prepare(
    "UPDATE rides SET status = 'closed' WHERE status != 'closed' AND expires_at IS NOT NULL AND expires_at <= ?"
  ).run(Date.now());
}

function formatRide(db, rideRow, currentUserId) {
  const allRows = db
    .prepare(
      `SELECT u.id, u.name, rm.status, rm.joined_at
       FROM ride_members rm
       JOIN users u ON u.id = rm.user_id
       WHERE rm.ride_id = ?
       ORDER BY rm.joined_at ASC`
    )
    .all(rideRow.id);

  const ratingMap = getRatingMapForUsers(
    db,
    [rideRow.creator_id, ...allRows.map((m) => m.id)]
  );

  const myRatingsRows = db
    .prepare('SELECT rated_user_id, score FROM ratings WHERE ride_id = ? AND rater_id = ?')
    .all(rideRow.id, currentUserId);
  const myRatingsGiven = {};
  for (const r of myRatingsRows) {
    myRatingsGiven[r.rated_user_id] = r.score;
  }

  const enrichUser = (u) => {
    const stats = ratingMap.get(u.id) || { ratingAvg: null, ratingCount: 0 };
    return {
      id: u.id,
      name: u.name,
      ratingAvg: stats.ratingAvg,
      ratingCount: stats.ratingCount,
      myRating: myRatingsGiven[u.id] || null,
    };
  };

  const acceptedMembers = allRows.filter((m) => m.status === 'accepted').map(enrichUser);
  const pendingRequests = allRows.filter((m) => m.status === 'pending').map(enrichUser);

  const myRow = allRows.find((m) => m.id === currentUserId);
  const myRequestStatus = rideRow.creator_id === currentUserId ? 'accepted' : myRow ? myRow.status : null;

  const currentFellows = acceptedMembers.length;
  const maxFellows = rideRow.max_fellows;
  const splitTarget = Math.max(currentFellows, maxFellows);
  const perPersonTarget = Math.ceil(rideRow.estimated_fare / splitTarget);
  const perPersonNow = currentFellows > 0 ? Math.ceil(rideRow.estimated_fare / currentFellows) : rideRow.estimated_fare;
  const creatorRating = ratingMap.get(rideRow.creator_id) || { ratingAvg: null, ratingCount: 0 };

  return {
    id: rideRow.id,
    creatorId: rideRow.creator_id,
    creatorName: rideRow.creator_name,
    creatorRatingAvg: creatorRating.ratingAvg,
    creatorRatingCount: creatorRating.ratingCount,
    source: rideRow.source,
    destination: rideRow.destination,
    departureLabel: rideRow.departure_label,
    maxFellows,
    currentFellows,
    estimatedFare: rideRow.estimated_fare,
    perPersonTarget,
    perPersonNow,
    note: rideRow.note,
    durationMinutes: rideRow.duration_minutes,
    expiresAt: rideRow.expires_at,
    isTimeBound: rideRow.expires_at !== null,
    status: rideRow.status,
    createdAt: rideRow.created_at,
    members: acceptedMembers,
    pendingRequests: rideRow.creator_id === currentUserId ? pendingRequests : [],
    pendingCount: pendingRequests.length,
    myRequestStatus,
    isJoined: myRequestStatus === 'accepted',
    isCreator: rideRow.creator_id === currentUserId,
  };
}

function getAllActiveRides(db, currentUserId, sourceFilter = '', destinationFilter = '') {
  closeExpiredRides(db);
  const rows = db
    .prepare(
      `SELECT r.*, u.name AS creator_name
       FROM rides r
       JOIN users u ON u.id = r.creator_id
       WHERE r.status = 'open'
       ORDER BY r.id DESC
       LIMIT 100`
    )
    .all();

  const src = sourceFilter.trim().toLowerCase();
  const dst = destinationFilter.trim().toLowerCase();

  return rows
    .filter((row) => {
      const matchSrc = !src || row.source.toLowerCase().includes(src);
      const matchDst = !dst || row.destination.toLowerCase().includes(dst);
      return matchSrc && matchDst;
    })
    .map((row) => formatRide(db, row, currentUserId));
}

function parseAndAuthorizeDmRoom(db, roomKey, userId) {
  const match = String(roomKey || '').match(/^dm:(\d+):(\d+)$/);
  if (!match) {
    return { status: 400, error: 'Invalid private chat room.' };
  }
  const rideId = Number(match[1]);
  const passengerId = Number(match[2]);

  const ride = db
    .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
    .get(rideId);

  if (!ride) {
    return { status: 404, error: 'Ride not found.' };
  }
  if (passengerId === ride.creator_id) {
    return { status: 400, error: 'Author cannot start a passenger thread with themselves.' };
  }
  if (userId !== ride.creator_id && userId !== passengerId) {
    return { status: 403, error: 'Private chat: only the ride author and this passenger can view or message here.' };
  }

  const passenger = db.prepare('SELECT id, name FROM users WHERE id = ?').get(passengerId);
  if (!passenger) {
    return { status: 404, error: 'Passenger user not found.' };
  }

  return { ride, rideId, passengerId, passenger };
}

function listPrivateChatsForUser(db, userId) {
  closeExpiredRides(db);

  // Gather all (rideId, passengerId) pairs where user is either ride author or the passenger,
  // from either existing private messages or ride_members (pending/accepted/rejected).
  const msgRooms = db
    .prepare(
      `SELECT DISTINCT m.room_key
       FROM messages m
       WHERE m.room_key LIKE 'dm:%'`
    )
    .all();

  const pairMap = new Map(); // key: "rideId:passengerId" -> { rideId, passengerId }

  for (const row of msgRooms) {
    const match = row.room_key.match(/^dm:(\d+):(\d+)$/);
    if (!match) continue;
    const rideId = Number(match[1]);
    const passengerId = Number(match[2]);
    pairMap.set(`${rideId}:${passengerId}`, { rideId, passengerId });
  }

  const memberRows = db
    .prepare(
      `SELECT rm.ride_id, rm.user_id AS passenger_id, r.creator_id
       FROM ride_members rm
       JOIN rides r ON r.id = rm.ride_id
       WHERE rm.user_id != r.creator_id
         AND (r.creator_id = ? OR rm.user_id = ?)`
    )
    .all(userId, userId);

  for (const row of memberRows) {
    pairMap.set(`${row.ride_id}:${row.passenger_id}`, {
      rideId: row.ride_id,
      passengerId: row.passenger_id,
    });
  }

  const threads = [];
  for (const { rideId, passengerId } of pairMap.values()) {
    const ride = db
      .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
      .get(rideId);
    if (!ride) continue;
    if (userId !== ride.creator_id && userId !== passengerId) continue;

    const passenger = db.prepare('SELECT id, name FROM users WHERE id = ?').get(passengerId);
    if (!passenger) continue;

    const roomKey = `dm:${rideId}:${passengerId}`;
    const lastMsg = db
      .prepare('SELECT id, text, sender_name, created_at FROM messages WHERE room_key = ? ORDER BY id DESC LIMIT 1')
      .get(roomKey);
    const msgCount = db
      .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE room_key = ?')
      .get(roomKey).cnt;
    const reqRow = db
      .prepare('SELECT status FROM ride_members WHERE ride_id = ? AND user_id = ?')
      .get(rideId, passengerId);
    const acceptedCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM ride_members WHERE ride_id = ? AND status = 'accepted'")
      .get(rideId).cnt;

    const isAuthor = userId === ride.creator_id;
    const peerId = isAuthor ? passenger.id : ride.creator_id;
    const peerName = isAuthor ? passenger.name : ride.creator_name;
    const peerRating = getUserRatingStats(db, peerId);

    const myRatingRow = db
      .prepare('SELECT score FROM ratings WHERE ride_id = ? AND rater_id = ? AND rated_user_id = ?')
      .get(rideId, userId, peerId);

    const userAccepted =
      isAuthor || reqRow?.status === 'accepted';
    const peerAccepted =
      !isAuthor || reqRow?.status === 'accepted';

    threads.push({
      roomKey,
      rideId,
      source: ride.source,
      destination: ride.destination,
      departureLabel: ride.departure_label,
      rideStatus: ride.status,
      estimatedFare: ride.estimated_fare,
      maxFellows: ride.max_fellows,
      currentFellows: acceptedCount,
      perPersonTarget: Math.ceil(ride.estimated_fare / Math.max(acceptedCount, ride.max_fellows)),
      isAuthor,
      passengerId,
      peerId,
      peerName,
      peerRatingAvg: peerRating.ratingAvg,
      peerRatingCount: peerRating.ratingCount,
      myRatingForPeer: myRatingRow?.score || null,
      canRatePeer: userAccepted && peerAccepted,
      requestStatus: reqRow?.status || null,
      lastMessageId: Number(lastMsg?.id || 0),
      lastMessage: lastMsg?.text || null,
      lastSenderName: lastMsg?.sender_name || null,
      lastMessageAt: lastMsg?.created_at || ride.created_at,
      messageCount: Number(msgCount || 0),
    });
  }

  threads.sort(
    (a, b) =>
      b.lastMessageId - a.lastMessageId ||
      String(b.lastMessageAt).localeCompare(String(a.lastMessageAt))
  );
  return threads;
}

function serveStaticFile(reqPath, res) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT' && !path.extname(safePath)) {
        fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (idxErr, idxContent) => {
          if (idxErr) {
            res.writeHead(404);
            res.end('Not found');
            return;
          }
          res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] });
          res.end(idxContent);
        });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

export function createApp({ dbPath = path.join(__dirname, 'data', 'autoshare.db') } = {}) {
  const db = initDatabase(dbPath);
  const hub = new RealtimeHub();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    try {
      // --- Auth routes ---
      if (pathname === '/api/auth/register' && method === 'POST') {
        const body = await readJsonBody(req);
        const name = String(body.name || '').trim();
        const identifier = String(body.identifier || '').trim().toLowerCase();
        const password = String(body.password || '');

        if (name.length < 2 || identifier.length < 3 || password.length < 4) {
          sendJson(res, 400, {
            error: 'Please enter your name (2+ chars), email/phone (3+ chars), and password (4+ chars).',
          });
          return;
        }

        const existing = db.prepare('SELECT id FROM users WHERE identifier = ?').get(identifier);
        if (existing) {
          sendJson(res, 409, { error: 'An account with this email or phone already exists. Please log in.' });
          return;
        }

        const passwordHash = hashPassword(password);
        const result = db
          .prepare('INSERT INTO users (name, identifier, password_hash) VALUES (?, ?, ?)')
          .run(name, identifier, passwordHash);

        const userId = Number(result.lastInsertRowid);
        const session = createSession(db, userId);

        sendJson(
          res,
          201,
          { user: { id: userId, name, identifier, ratingAvg: null, ratingCount: 0 }, token: session.token },
          { 'Set-Cookie': buildSessionCookie(session.token) }
        );
        return;
      }

      if (pathname === '/api/auth/login' && method === 'POST') {
        const body = await readJsonBody(req);
        const identifier = String(body.identifier || '').trim().toLowerCase();
        const password = String(body.password || '');

        const user = db
          .prepare('SELECT id, name, identifier, password_hash FROM users WHERE identifier = ?')
          .get(identifier);

        if (!user || !verifyPassword(password, user.password_hash)) {
          sendJson(res, 401, { error: 'Invalid email/phone or password.' });
          return;
        }

        const session = createSession(db, user.id);
        const rating = getUserRatingStats(db, user.id);
        sendJson(
          res,
          200,
          { user: { id: user.id, name: user.name, identifier: user.identifier, ...rating }, token: session.token },
          { 'Set-Cookie': buildSessionCookie(session.token) }
        );
        return;
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        const user = getAuthUser(req, db, url);
        if (user?.token) {
          db.prepare('DELETE FROM sessions WHERE token = ?').run(user.token);
        }
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie() });
        return;
      }

      if (pathname === '/api/auth/me' && method === 'GET') {
        const user = getAuthUser(req, db, url);
        if (!user) {
          sendJson(res, 401, { error: 'Not authenticated' });
          return;
        }
        const rating = getUserRatingStats(db, user.id);
        sendJson(res, 200, { user: { id: user.id, name: user.name, identifier: user.identifier, ...rating } });
        return;
      }

      // --- Protected API routes ---
      if (pathname.startsWith('/api/')) {
        const user = getAuthUser(req, db, url);
        if (!user) {
          sendJson(res, 401, { error: 'Please log in first.' });
          return;
        }

        if (pathname === '/api/events' && method === 'GET') {
          hub.addClient(res, user.id);
          return;
        }

        if (pathname === '/api/rides' && method === 'GET') {
          const source = url.searchParams.get('source') || '';
          const destination = url.searchParams.get('destination') || '';
          const rides = getAllActiveRides(db, user.id, source, destination);
          sendJson(res, 200, { rides });
          return;
        }

        if (pathname === '/api/rides' && method === 'POST') {
          const body = await readJsonBody(req);
          const source = String(body.source || '').trim();
          const destination = String(body.destination || '').trim();
          const departureLabel = String(body.departureLabel || 'Leaving Now').trim() || 'Leaving Now';
          const maxFellows = Number(body.maxFellows) === 2 ? 2 : 3;
          const estimatedFare = Math.max(20, Math.min(5000, Math.round(Number(body.estimatedFare) || 90)));
          const note = String(body.note || '').trim().slice(0, 140);

          let durationMinutes = null;
          let expiresAt = null;
          if (body.durationMinutes !== null && body.durationMinutes !== undefined && body.durationMinutes !== '' && body.durationMinutes !== 'none') {
            const parsed = Math.round(Number(body.durationMinutes));
            if (!Number.isFinite(parsed) || parsed < 1 || parsed > 10080) {
              sendJson(res, 400, { error: 'Posting duration must be between 1 minute and 7 days, or No time bound.' });
              return;
            }
            durationMinutes = parsed;
            expiresAt = Date.now() + durationMinutes * 60 * 1000;
          }

          if (source.length < 2 || destination.length < 2) {
            sendJson(res, 400, { error: 'Both pickup location (From) and destination (To) are required.' });
            return;
          }

          const insertRes = db
            .prepare(
              `INSERT INTO rides (creator_id, source, destination, departure_label, max_fellows, estimated_fare, note, duration_minutes, expires_at, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`
            )
            .run(user.id, source, destination, departureLabel, maxFellows, estimatedFare, note, durationMinutes, expiresAt);

          const rideId = Number(insertRes.lastInsertRowid);
          db.prepare("INSERT INTO ride_members (ride_id, user_id, status) VALUES (?, ?, 'accepted')").run(rideId, user.id);

          const rideRow = db
            .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
            .get(rideId);
          const formatted = formatRide(db, rideRow, user.id);

          hub.broadcast('rides_updated', { rideId });
          sendJson(res, 201, { ride: formatted });
          return;
        }

        // Request to join a ride (or alias /join) -> creates a 'pending' request for the issuer to accept/reject
        const requestMatch = pathname.match(/^\/api\/rides\/(\d+)\/(?:request|join)$/);
        if (requestMatch && method === 'POST') {
          closeExpiredRides(db);
          const rideId = Number(requestMatch[1]);
          const rideRow = db
            .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
            .get(rideId);

          if (!rideRow || rideRow.status === 'closed') {
            sendJson(res, 404, { error: 'Ride not found, expired, or closed.' });
            return;
          }
          if (rideRow.creator_id === user.id) {
            sendJson(res, 400, { error: 'You are the author of this ride.' });
            return;
          }

          const existing = db
            .prepare('SELECT status FROM ride_members WHERE ride_id = ? AND user_id = ?')
            .get(rideId, user.id);

          if (existing?.status === 'rejected') {
            sendJson(res, 403, { error: 'Your request for this ride was declined by the author.' });
            return;
          }

          if (!existing) {
            const acceptedCount = db
              .prepare("SELECT COUNT(*) AS count FROM ride_members WHERE ride_id = ? AND status = 'accepted'")
              .get(rideId).count;

            if (acceptedCount >= rideRow.max_fellows) {
              sendJson(res, 409, { error: 'This auto ride is already full!' });
              return;
            }

            db.prepare("INSERT INTO ride_members (ride_id, user_id, status) VALUES (?, ?, 'pending')").run(
              rideId,
              user.id
            );

            // Notify author and requester privately
            hub.sendToUsers([rideRow.creator_id, user.id], 'chats_updated', { rideId, passengerId: user.id });
          }

          const updated = db
            .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
            .get(rideId);
          hub.broadcast('rides_updated', { rideId });
          sendJson(res, 200, { ride: formatRide(db, updated, user.id) });
          return;
        }

        // Issuer accepts or rejects a passenger's join request
        const respondMatch = pathname.match(/^\/api\/rides\/(\d+)\/respond$/);
        if (respondMatch && method === 'POST') {
          closeExpiredRides(db);
          const rideId = Number(respondMatch[1]);
          const body = await readJsonBody(req);
          const passengerId = Number(body.passengerId);
          const decision = body.decision === 'accept' ? 'accept' : body.decision === 'reject' ? 'reject' : null;

          if (!Number.isInteger(passengerId) || !decision) {
            sendJson(res, 400, { error: 'Valid passengerId and decision (accept or reject) are required.' });
            return;
          }

          const rideRow = db
            .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
            .get(rideId);

          if (!rideRow || rideRow.status === 'closed') {
            sendJson(res, 404, { error: 'Ride not found or already closed.' });
            return;
          }
          if (rideRow.creator_id !== user.id) {
            sendJson(res, 403, { error: 'Only the ride author can accept or reject requests.' });
            return;
          }
          if (passengerId === user.id) {
            sendJson(res, 400, { error: 'Cannot accept/reject yourself.' });
            return;
          }

          const memberRow = db
            .prepare('SELECT status FROM ride_members WHERE ride_id = ? AND user_id = ?')
            .get(rideId, passengerId);

          if (!memberRow) {
            sendJson(res, 404, { error: 'No join request found for this passenger.' });
            return;
          }

          let autoDeleted = false;
          if (decision === 'accept') {
            if (memberRow.status !== 'accepted') {
              const acceptedCount = db
                .prepare("SELECT COUNT(*) AS count FROM ride_members WHERE ride_id = ? AND status = 'accepted'")
                .get(rideId).count;
              if (acceptedCount >= rideRow.max_fellows) {
                sendJson(res, 409, { error: 'This ride is already full.' });
                return;
              }
              db.prepare("UPDATE ride_members SET status = 'accepted' WHERE ride_id = ? AND user_id = ?").run(
                rideId,
                passengerId
              );
              const newCount = acceptedCount + 1;
              if (newCount >= rideRow.max_fellows) {
                // Automatically remove full ride from the active board and clear leftover pending requests
                db.prepare("UPDATE rides SET status = 'closed' WHERE id = ?").run(rideId);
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
            if (acceptedCount < rideRow.max_fellows) {
              db.prepare("UPDATE rides SET status = 'open' WHERE id = ?").run(rideId);
            }
          }

          const updated = db
            .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
            .get(rideId);
          hub.broadcast('rides_updated', { rideId, autoDeleted });
          hub.sendToUsers([rideRow.creator_id, passengerId], 'chats_updated', { rideId, passengerId });
          sendJson(res, 200, { ride: formatRide(db, updated, user.id), autoDeleted });
          return;
        }

        const leaveMatch = pathname.match(/^\/api\/rides\/(\d+)\/leave$/);
        if (leaveMatch && method === 'POST') {
          const rideId = Number(leaveMatch[1]);
          const rideRow = db
            .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
            .get(rideId);

          if (!rideRow) {
            sendJson(res, 404, { error: 'Ride not found.' });
            return;
          }
          if (rideRow.creator_id === user.id) {
            sendJson(res, 400, { error: 'Ride author should close the ride instead of leaving.' });
            return;
          }

          db.prepare('DELETE FROM ride_members WHERE ride_id = ? AND user_id = ?').run(rideId, user.id);
          const remaining = db
            .prepare("SELECT COUNT(*) AS count FROM ride_members WHERE ride_id = ? AND status = 'accepted'")
            .get(rideId).count;

          if (rideRow.status !== 'closed') {
            const nextStatus = remaining >= rideRow.max_fellows ? 'full' : 'open';
            db.prepare('UPDATE rides SET status = ? WHERE id = ?').run(nextStatus, rideId);
          }

          hub.broadcast('rides_updated', { rideId });
          hub.sendToUsers([rideRow.creator_id, user.id], 'chats_updated', { rideId, passengerId: user.id });
          sendJson(res, 200, { ok: true, remaining });
          return;
        }

        const deleteMatch = pathname.match(/^\/api\/rides\/(\d+)$/);
        if (deleteMatch && method === 'DELETE') {
          const rideId = Number(deleteMatch[1]);
          const rideRow = db.prepare('SELECT * FROM rides WHERE id = ?').get(rideId);
          if (!rideRow) {
            sendJson(res, 404, { error: 'Ride not found.' });
            return;
          }
          if (rideRow.creator_id !== user.id) {
            sendJson(res, 403, { error: 'Only the creator can close this ride.' });
            return;
          }
          db.prepare("UPDATE rides SET status = 'closed' WHERE id = ?").run(rideId);
          hub.broadcast('rides_updated', { rideId });
          sendJson(res, 200, { ok: true });
          return;
        }

        // Ratings endpoint
        if (pathname === '/api/ratings' && method === 'POST') {
          const body = await readJsonBody(req);
          const rideId = Number(body.rideId);
          const ratedUserId = Number(body.ratedUserId);
          const score = Math.round(Number(body.score));
          const comment = String(body.comment || '').trim().slice(0, 200);

          if (!Number.isInteger(rideId) || !Number.isInteger(ratedUserId) || !Number.isInteger(score) || score < 1 || score > 5) {
            sendJson(res, 400, { error: 'Valid rideId, ratedUserId, and score (1-5) are required.' });
            return;
          }
          if (ratedUserId === user.id) {
            sendJson(res, 400, { error: 'You cannot rate yourself.' });
            return;
          }

          const raterAccepted = db
            .prepare("SELECT 1 FROM ride_members WHERE ride_id = ? AND user_id = ? AND status = 'accepted'")
            .get(rideId, user.id);
          const targetAccepted = db
            .prepare("SELECT 1 FROM ride_members WHERE ride_id = ? AND user_id = ? AND status = 'accepted'")
            .get(rideId, ratedUserId);

          if (!raterAccepted || !targetAccepted) {
            sendJson(res, 403, { error: 'You can only rate accepted co-riders on the same ride.' });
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
          sendJson(res, 201, { ratedUserId, score, ...stats });
          return;
        }

        // Private 1-on-1 chat threads list
        if (pathname === '/api/chats' && method === 'GET') {
          const chats = listPrivateChatsForUser(db, user.id);
          sendJson(res, 200, { chats });
          return;
        }

        // Private 1-on-1 messages history
        if (pathname === '/api/messages' && method === 'GET') {
          const roomKey = String(url.searchParams.get('room') || '');
          const authz = parseAndAuthorizeDmRoom(db, roomKey, user.id);
          if (authz.error) {
            sendJson(res, authz.status, { error: authz.error });
            return;
          }

          const messages = db
            .prepare(
              `SELECT id, room_key AS roomKey, user_id AS userId, sender_name AS senderName, text, created_at AS createdAt
               FROM messages
               WHERE room_key = ?
               ORDER BY id ASC
               LIMIT 100`
            )
            .all(roomKey);
          sendJson(res, 200, { roomKey, messages });
          return;
        }

        // Send private 1-on-1 message
        if (pathname === '/api/messages' && method === 'POST') {
          const body = await readJsonBody(req);
          const roomKey = String(body.roomKey || '');
          const text = String(body.text || '').trim().slice(0, 500);

          const authz = parseAndAuthorizeDmRoom(db, roomKey, user.id);
          if (authz.error) {
            sendJson(res, authz.status, { error: authz.error });
            return;
          }
          if (!text) {
            sendJson(res, 400, { error: 'Message cannot be empty.' });
            return;
          }

          const result = db
            .prepare('INSERT INTO messages (room_key, user_id, sender_name, text) VALUES (?, ?, ?, ?)')
            .run(roomKey, user.id, user.name, text);

          const message = db
            .prepare(
              `SELECT id, room_key AS roomKey, user_id AS userId, sender_name AS senderName, text, created_at AS createdAt
               FROM messages WHERE id = ?`
            )
            .get(Number(result.lastInsertRowid));

          const recipients = [authz.ride.creator_id, authz.passengerId];
          hub.sendToUsers(recipients, 'message_created', { roomKey, message });
          hub.sendToUsers(recipients, 'chats_updated', { roomKey });
          sendJson(res, 201, { message });
          return;
        }

        sendJson(res, 404, { error: 'API route not found.' });
        return;
      }

      // --- Static files ---
      serveStaticFile(pathname, res);
    } catch (err) {
      if (err.message === 'INVALID_JSON') {
        sendJson(res, 400, { error: 'Invalid JSON request body.' });
        return;
      }
      if (err.message === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { error: 'Request payload too large.' });
        return;
      }
      console.error('Server error:', err);
      sendJson(res, 500, { error: 'Internal server error.' });
    }
  });

  server.on('close', () => {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  });

  return { server, db, hub };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const { server } = createApp();
  server.listen(port, () => {
    console.log(`AutoShare server running at http://localhost:${port}`);
  });
}
