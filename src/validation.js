import { Errors } from './errors.js';

export function isValidCoordinatePair(lat, lng) {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Validates optional coordinate fields (both must be present and valid, or both null/undefined).
 */
export function parseOptionalCoords(latRaw, lngRaw, label = 'location') {
  const latEmpty = latRaw === undefined || latRaw === null || latRaw === '';
  const lngEmpty = lngRaw === undefined || lngRaw === null || lngRaw === '';
  if (latEmpty && lngEmpty) return { lat: null, lng: null };
  if (latEmpty !== lngEmpty) {
    throw Errors.badRequest(`Both latitude and longitude are required for ${label}.`, 'INVALID_COORDINATES');
  }
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!isValidCoordinatePair(lat, lng)) {
    throw Errors.badRequest(
      `Invalid ${label} coordinates: latitude must be in [-90, 90] and longitude in [-180, 180].`,
      'INVALID_COORDINATES'
    );
  }
  return { lat, lng };
}

export function parseRequiredCoords(latRaw, lngRaw, label = 'location') {
  const coords = parseOptionalCoords(latRaw, lngRaw, label);
  if (coords.lat === null || coords.lng === null) {
    throw Errors.badRequest(`Valid ${label} coordinates (lat, lng) are required.`, 'INVALID_COORDINATES');
  }
  return coords;
}

export function parsePositiveInt(raw, fieldName, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw Errors.badRequest(`${fieldName} must be an integer between ${min} and ${max}.`, 'VALIDATION_ERROR');
  }
  return num;
}

export function parseTimestampMs(raw, fieldName = 'departureTime', { allowPastMs = 5 * 60_000, maxFutureMs = 30 * 24 * 3600_000 } = {}) {
  if (raw === undefined || raw === null || raw === '') return null;
  let ts;
  if (typeof raw === 'number') {
    ts = raw;
  } else {
    const asNum = Number(raw);
    ts = Number.isFinite(asNum) ? asNum : Date.parse(String(raw));
  }
  if (!Number.isFinite(ts) || ts <= 0) {
    throw Errors.badRequest(`Invalid ${fieldName} timestamp.`, 'INVALID_TIMESTAMP');
  }
  const now = Date.now();
  if (ts < now - allowPastMs || ts > now + maxFutureMs) {
    throw Errors.badRequest(`${fieldName} must be within a valid scheduling window.`, 'INVALID_TIMESTAMP');
  }
  return Math.round(ts);
}

export function parsePagination(searchParams, { defaultLimit = 20, maxLimit = 100 } = {}) {
  const pageRaw = searchParams.get('page');
  const limitRaw = searchParams.get('limit');
  const page = pageRaw === null ? 1 : Number(pageRaw);
  const limit = limitRaw === null ? defaultLimit : Number(limitRaw);

  if (!Number.isInteger(page) || page < 1 || page > 10_000) {
    throw Errors.badRequest('page must be a positive integer.', 'VALIDATION_ERROR');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw Errors.badRequest(`limit must be an integer between 1 and ${maxLimit}.`, 'VALIDATION_ERROR');
  }
  return { page, limit, offset: (page - 1) * limit };
}

export function sanitizeString(raw, maxLen = 200) {
  return String(raw ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function parseDurationMinutes(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 'none') {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || Math.round(parsed) < 1 || Math.round(parsed) > 10080) {
    throw Errors.badRequest(
      'Posting duration must be between 1 minute and 7 days, or No time bound.',
      'VALIDATION_ERROR'
    );
  }
  return Math.round(parsed);
}

export function parseMaxFellows(raw, { strict = false } = {}) {
  if (raw === undefined || raw === null || raw === '') return 3;
  const n = Number(raw);
  if (n === 2 || n === 3) return n;
  if (strict) {
    throw Errors.badRequest('maxFellows (passenger capacity) must be 2 or 3.', 'VALIDATION_ERROR');
  }
  return 3;
}

export function parseEstimatedFare(raw, { min = 20, max = 5000, defaultValue = 90, strict = false } = {}) {
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    if (strict) throw Errors.badRequest('estimatedFare must be a valid number.', 'VALIDATION_ERROR');
    return defaultValue;
  }
  const rounded = Math.round(n);
  if (rounded < min || rounded > max) {
    if (strict) {
      throw Errors.badRequest(`estimatedFare must be between ${min} and ${max}.`, 'VALIDATION_ERROR');
    }
    return Math.max(min, Math.min(max, rounded));
  }
  return rounded;
}

export function validateIdentifier(raw) {
  const value = sanitizeString(raw, 120).toLowerCase();
  if (value.length < 3) {
    throw Errors.badRequest('Email or phone must be at least 3 characters.', 'VALIDATION_ERROR');
  }
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  const isPhone = /^\+?[0-9][0-9\s-]{6,18}$/.test(value);
  const isUsername = /^[a-z0-9._+-]{3,64}$/.test(value);
  if (!isEmail && !isPhone && !isUsername) {
    throw Errors.badRequest('Enter a valid email address or phone number.', 'VALIDATION_ERROR');
  }
  return value;
}

export function normalizePhone(raw) {
  const cleaned = String(raw || '').replace(/[^\d+]/g, '');
  if (!/^\+?\d{7,15}$/.test(cleaned)) {
    throw Errors.badRequest('Enter a valid phone number (7-15 digits).', 'VALIDATION_ERROR');
  }
  return cleaned;
}
