import { Errors } from '../errors.js';
import { closeExpiredRides, getRatingMapForUsers } from './rides.js';

export function parseAndAuthorizeDmRoom(db, roomKey, userId) {
  const match = String(roomKey || '').match(/^dm:(\d+):(\d+)$/);
  if (!match) {
    throw Errors.badRequest('Invalid private chat room.', 'INVALID_ROOM');
  }
  const rideId = Number(match[1]);
  const passengerId = Number(match[2]);

  const ride = db
    .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
    .get(rideId);

  if (!ride) {
    throw Errors.notFound('Ride not found.');
  }
  if (passengerId === ride.creator_id) {
    throw Errors.badRequest('Author cannot start a passenger thread with themselves.');
  }
  if (userId !== ride.creator_id && userId !== passengerId) {
    throw Errors.forbidden('Private chat: only the ride author and this passenger can view or message here.');
  }

  const passenger = db.prepare('SELECT id, name FROM users WHERE id = ?').get(passengerId);
  if (!passenger) {
    throw Errors.notFound('Passenger user not found.');
  }

  return { ride, rideId, passengerId, passenger };
}

/**
 * Eliminates the original N+1 / full-table scan by scoping candidate rooms to `userId`
 * and batch-fetching ride details, member counts, last messages, and ratings.
 */
export function listPrivateChatsForUser(db, userId) {
  closeExpiredRides(db);

  // 1. Gather only (rideId, passengerId) pairs involving userId
  const msgPairs = db
    .prepare(
      `SELECT DISTINCT m.ride_id, m.passenger_id
       FROM messages m
       JOIN rides r ON r.id = m.ride_id
       WHERE m.ride_id IS NOT NULL
         AND m.passenger_id IS NOT NULL
         AND (r.creator_id = ? OR m.passenger_id = ?)`
    )
    .all(userId, userId);

  const memberPairs = db
    .prepare(
      `SELECT rm.ride_id, rm.user_id AS passenger_id
       FROM ride_members rm
       JOIN rides r ON r.id = rm.ride_id
       WHERE rm.user_id != r.creator_id
         AND (r.creator_id = ? OR rm.user_id = ?)`
    )
    .all(userId, userId);

  const pairMap = new Map();
  for (const row of msgPairs) {
    pairMap.set(`${row.ride_id}:${row.passenger_id}`, { rideId: row.ride_id, passengerId: row.passenger_id });
  }
  for (const row of memberPairs) {
    pairMap.set(`${row.ride_id}:${row.passenger_id}`, { rideId: row.ride_id, passengerId: row.passenger_id });
  }

  if (pairMap.size === 0) return [];

  const pairs = [...pairMap.values()];
  const rideIds = [...new Set(pairs.map((p) => p.rideId))];
  const passengerIds = [...new Set(pairs.map((p) => p.passengerId))];
  const roomKeys = pairs.map((p) => `dm:${p.rideId}:${p.passengerId}`);

  const ridePh = rideIds.map(() => '?').join(',');
  const userPh = passengerIds.map(() => '?').join(',');
  const roomPh = roomKeys.map(() => '?').join(',');

  // 2. Batch load rides
  const rides = db
    .prepare(`SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id IN (${ridePh})`)
    .all(...rideIds);
  const rideMap = new Map(rides.map((r) => [r.id, r]));

  // 3. Batch load passengers
  const passengers = db.prepare(`SELECT id, name FROM users WHERE id IN (${userPh})`).all(...passengerIds);
  const passengerMap = new Map(passengers.map((u) => [u.id, u]));

  // 4. Batch load member status & accepted counts per ride
  const memberRows = db
    .prepare(`SELECT ride_id, user_id, status FROM ride_members WHERE ride_id IN (${ridePh})`)
    .all(...rideIds);
  const memberStatusMap = new Map();
  const acceptedCountMap = new Map();
  for (const m of memberRows) {
    memberStatusMap.set(`${m.ride_id}:${m.user_id}`, m.status);
    if (m.status === 'accepted') {
      acceptedCountMap.set(m.ride_id, (acceptedCountMap.get(m.ride_id) || 0) + 1);
    }
  }

  // 5. Batch load last message & counts per room_key
  const msgStatsRows = db
    .prepare(
      `SELECT m.room_key, COUNT(*) AS cnt, MAX(m.id) AS max_id
       FROM messages m
       WHERE m.room_key IN (${roomPh})
       GROUP BY m.room_key`
    )
    .all(...roomKeys);
  const msgCountMap = new Map();
  const lastMsgIds = [];
  for (const s of msgStatsRows) {
    msgCountMap.set(s.room_key, Number(s.cnt || 0));
    if (s.max_id) lastMsgIds.push(Number(s.max_id));
  }

  const lastMsgMap = new Map();
  if (lastMsgIds.length > 0) {
    const idPh = lastMsgIds.map(() => '?').join(',');
    const lastMsgs = db
      .prepare(`SELECT id, room_key, text, sender_name, created_at FROM messages WHERE id IN (${idPh})`)
      .all(...lastMsgIds);
    for (const lm of lastMsgs) lastMsgMap.set(lm.room_key, lm);
  }

  // 6. Batch load ratings for all peers & my ratings
  const peerIds = pairs
    .map((p) => {
      const r = rideMap.get(p.rideId);
      if (!r) return null;
      return userId === r.creator_id ? p.passengerId : r.creator_id;
    })
    .filter((id) => Number.isInteger(id));
  const ratingMap = getRatingMapForUsers(db, peerIds);

  const myRatingRows = db
    .prepare(`SELECT ride_id, rated_user_id, score FROM ratings WHERE ride_id IN (${ridePh}) AND rater_id = ?`)
    .all(...rideIds, userId);
  const myRatingMap = new Map();
  for (const mr of myRatingRows) {
    myRatingMap.set(`${mr.ride_id}:${mr.rated_user_id}`, mr.score);
  }

  const threads = [];
  for (const { rideId, passengerId } of pairs) {
    const ride = rideMap.get(rideId);
    const passenger = passengerMap.get(passengerId);
    if (!ride || !passenger) continue;
    if (userId !== ride.creator_id && userId !== passengerId) continue;

    const roomKey = `dm:${rideId}:${passengerId}`;
    const lastMsg = lastMsgMap.get(roomKey);
    const msgCount = msgCountMap.get(roomKey) || 0;
    const requestStatus = memberStatusMap.get(`${rideId}:${passengerId}`) || null;
    const acceptedCount = acceptedCountMap.get(rideId) || 0;

    const isAuthor = userId === ride.creator_id;
    const peerId = isAuthor ? passenger.id : ride.creator_id;
    const peerName = isAuthor ? passenger.name : ride.creator_name;
    const peerRating = ratingMap.get(peerId) || { ratingAvg: null, ratingCount: 0 };

    const userAccepted = isAuthor || requestStatus === 'accepted';
    const peerAccepted = !isAuthor || requestStatus === 'accepted';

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
      myRatingForPeer: myRatingMap.get(`${rideId}:${peerId}`) || null,
      canRatePeer: userAccepted && peerAccepted,
      requestStatus,
      lastMessageId: Number(lastMsg?.id || 0),
      lastMessage: lastMsg?.text || null,
      lastSenderName: lastMsg?.sender_name || null,
      lastMessageAt: lastMsg?.created_at || ride.created_at,
      messageCount: msgCount,
    });
  }

  threads.sort(
    (a, b) =>
      b.lastMessageId - a.lastMessageId ||
      String(b.lastMessageAt).localeCompare(String(a.lastMessageAt))
  );
  return threads;
}

export function getRoomMessages(db, roomKey, userId, { limit = 100 } = {}) {
  parseAndAuthorizeDmRoom(db, roomKey, userId);
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
  return db
    .prepare(
      `SELECT id, room_key AS roomKey, user_id AS userId, sender_name AS senderName, text, created_at AS createdAt
       FROM messages
       WHERE room_key = ?
       ORDER BY id ASC
       LIMIT ?`
    )
    .all(roomKey, safeLimit);
}

export function sendRoomMessage(db, roomKey, user, text) {
  const authz = parseAndAuthorizeDmRoom(db, roomKey, user.id);
  const trimmed = String(text || '').trim().slice(0, 500);
  if (!trimmed) {
    throw Errors.badRequest('Message cannot be empty.');
  }

  const result = db
    .prepare(
      'INSERT INTO messages (room_key, ride_id, passenger_id, user_id, sender_name, text) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(roomKey, authz.rideId, authz.passengerId, user.id, user.name, trimmed);

  const message = db
    .prepare(
      `SELECT id, room_key AS roomKey, user_id AS userId, sender_name AS senderName, text, created_at AS createdAt
       FROM messages WHERE id = ?`
    )
    .get(Number(result.lastInsertRowid));

  return {
    message,
    recipients: [authz.ride.creator_id, authz.passengerId],
  };
}
