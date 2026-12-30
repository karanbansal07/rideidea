const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

const REDACTED_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'token',
  'authorization',
  'cookie',
  'set-cookie',
  'otp',
  'secret',
  'pin',
  'ridepin',
  'ride_pin',
  'sessiontoken',
  'pickuplat',
  'pickuplng',
  'pickup_lat',
  'pickup_lng',
  'destlat',
  'destlng',
  'dest_lat',
  'dest_lng',
  'lat',
  'lng',
  'latitude',
  'longitude',
]);

function sanitize(value, depth = 0) {
  if (depth > 4) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      code: value.code,
      ...(depth === 0 ? { stack: value.stack?.split('\n').slice(0, 6).join('\n') } : {}),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitize(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (REDACTED_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitize(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/**
 * Structured JSON logger with automatic redaction of credentials, tokens, OTPs, PINs, and precise coordinates.
 */
export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;

  function emit(lvl, msg, meta = {}) {
    if ((LEVELS[lvl] ?? 100) < threshold) return;
    const entry = {
      ts: new Date().toISOString(),
      level: lvl,
      msg,
      ...sanitize(meta),
    };
    const line = JSON.stringify(entry);
    if (lvl === 'error' || lvl === 'warn') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }

  return {
    debug: (msg, meta) => emit('debug', msg, meta),
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
  };
}
