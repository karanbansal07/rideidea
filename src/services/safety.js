import { Errors } from '../errors.js';
import { fuzzCoordinate } from './geo.js';
import { normalizePhone, sanitizeString } from '../validation.js';

export function getBlockedUserIdsFor(db, userId) {
  if (!userId) return new Set();
  const rows = db
    .prepare(
      `SELECT blocked_id AS uid FROM user_blocks WHERE blocker_id = ?
       UNION
       SELECT blocker_id AS uid FROM user_blocks WHERE blocked_id = ?`
    )
    .all(userId, userId);
  return new Set(rows.map((r) => r.uid));
}

export function blockUser(db, blockerId, blockedId, reason = '') {
  if (!Number.isInteger(blockedId) || blockedId === blockerId) {
    throw Errors.badRequest('Invalid user to block.');
  }
  const target = db.prepare('SELECT id, name FROM users WHERE id = ?').get(blockedId);
  if (!target) throw Errors.notFound('User not found.');

  db.prepare(
    `INSERT INTO user_blocks (blocker_id, blocked_id, reason, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(blocker_id, blocked_id) DO UPDATE SET reason = excluded.reason`
  ).run(blockerId, blockedId, sanitizeString(reason, 200), Date.now());

  return { blockedUserId: blockedId, name: target.name };
}

export function unblockUser(db, blockerId, blockedId) {
  db.prepare('DELETE FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?').run(blockerId, blockedId);
  return { unblockedUserId: blockedId };
}

export function listBlockedUsers(db, blockerId) {
  return db
    .prepare(
      `SELECT ub.blocked_id AS userId, u.name, ub.reason, ub.created_at AS createdAt
       FROM user_blocks ub
       JOIN users u ON u.id = ub.blocked_id
       WHERE ub.blocker_id = ?
       ORDER BY ub.created_at DESC`
    )
    .all(blockerId);
}

const REPORT_CATEGORIES = new Set(['safety', 'harassment', 'no_show', 'fare_dispute', 'spam', 'other']);

export function createSafetyReport(db, { reporterId, reportedUserId, rideId = null, category = 'other', description = '' }) {
  if (!Number.isInteger(reportedUserId) || reportedUserId === reporterId) {
    throw Errors.badRequest('Invalid reportedUserId.');
  }
  const target = db.prepare('SELECT id FROM users WHERE id = ?').get(reportedUserId);
  if (!target) throw Errors.notFound('Reported user not found.');

  const safeCat = REPORT_CATEGORIES.has(category) ? category : 'other';
  const res = db
    .prepare(
      `INSERT INTO safety_reports (ride_id, reporter_id, reported_user_id, category, description, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?)`
    )
    .run(rideId, reporterId, reportedUserId, safeCat, sanitizeString(description, 500), Date.now());

  return {
    id: Number(res.lastInsertRowid),
    rideId,
    reportedUserId,
    category: safeCat,
    status: 'open',
  };
}

export function addEmergencyContact(db, userId, { name, phone, relation = 'Family' }) {
  const cleanName = sanitizeString(name, 80);
  if (cleanName.length < 2) {
    throw Errors.badRequest('Emergency contact name must be at least 2 characters.');
  }
  const cleanPhone = normalizePhone(phone);
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM emergency_contacts WHERE user_id = ?').get(userId).cnt;
  if (count >= 5) {
    throw Errors.badRequest('You can store at most 5 emergency contacts.');
  }

  const res = db
    .prepare(
      `INSERT INTO emergency_contacts (user_id, name, phone, relation, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(userId, cleanName, cleanPhone, sanitizeString(relation, 40) || 'Family', Date.now());

  return {
    id: Number(res.lastInsertRowid),
    name: cleanName,
    phone: cleanPhone,
    relation: sanitizeString(relation, 40) || 'Family',
  };
}

export function listEmergencyContacts(db, userId) {
  return db
    .prepare(
      'SELECT id, name, phone, relation, created_at AS createdAt FROM emergency_contacts WHERE user_id = ? ORDER BY id ASC'
    )
    .all(userId);
}

export function deleteEmergencyContact(db, userId, contactId) {
  const res = db.prepare('DELETE FROM emergency_contacts WHERE id = ? AND user_id = ?').run(contactId, userId);
  if (!res.changes) throw Errors.notFound('Emergency contact not found.');
  return { deletedId: contactId };
}

/**
 * Generates a privacy-safe ride summary suitable for sharing with emergency contacts
 * (never exposes precise coordinates, passwords, emails, or internal session tokens).
 */
export function buildShareableRideSummary(db, rideId, userId) {
  const ride = db
    .prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id WHERE r.id = ?')
    .get(rideId);
  if (!ride) throw Errors.notFound('Ride not found.');

  const member = db
    .prepare("SELECT status FROM ride_members WHERE ride_id = ? AND user_id = ? AND status = 'accepted'")
    .get(rideId, userId);
  if (!member && ride.creator_id !== userId) {
    throw Errors.forbidden('Only ride participants can generate a shareable safety summary.');
  }

  const coRiders = db
    .prepare(
      `SELECT u.name
       FROM ride_members rm
       JOIN users u ON u.id = rm.user_id
       WHERE rm.ride_id = ? AND rm.status = 'accepted'`
    )
    .all(rideId)
    .map((r) => r.name);

  return {
    rideRef: ride.ride_ref || `AS-${ride.id}`,
    status: ride.lifecycle_state || ride.status,
    source: ride.source,
    destination: ride.destination,
    departureLabel: ride.departure_label,
    estimatedFare: ride.estimated_fare,
    coRiders,
    pickupApprox: Number.isFinite(ride.pickup_lat) ? fuzzCoordinate(ride.pickup_lat, ride.pickup_lng) : null,
    destApprox: Number.isFinite(ride.dest_lat) ? fuzzCoordinate(ride.dest_lat, ride.dest_lng) : null,
    generatedAt: new Date().toISOString(),
  };
}
