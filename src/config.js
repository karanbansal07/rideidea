import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function parsePositiveInt(val, fallback, name, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`Invalid environment variable ${name}: expected integer in [${min}, ${max}]`);
  }
  return num;
}

function parsePositiveFloat(val, fallback, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new Error(`Invalid environment variable ${name}: expected number in [${min}, ${max}]`);
  }
  return num;
}

function parseBoolean(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const normalized = String(val).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

/**
 * Loads and validates runtime configuration from environment variables and optional overrides.
 */
export function loadConfig(overrides = {}) {
  const env = process.env;
  const nodeEnv = overrides.nodeEnv || env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';

  const matchingWeights = {
    pickup: overrides.matching?.weights?.pickup ?? parsePositiveFloat(env.MATCH_WEIGHT_PICKUP, 0.30, 'MATCH_WEIGHT_PICKUP', { min: 0, max: 10 }),
    destination: overrides.matching?.weights?.destination ?? parsePositiveFloat(env.MATCH_WEIGHT_DESTINATION, 0.30, 'MATCH_WEIGHT_DESTINATION', { min: 0, max: 10 }),
    time: overrides.matching?.weights?.time ?? parsePositiveFloat(env.MATCH_WEIGHT_TIME, 0.20, 'MATCH_WEIGHT_TIME', { min: 0, max: 10 }),
    route: overrides.matching?.weights?.route ?? parsePositiveFloat(env.MATCH_WEIGHT_ROUTE, 0.20, 'MATCH_WEIGHT_ROUTE', { min: 0, max: 10 }),
  };

  const weightSum =
    matchingWeights.pickup + matchingWeights.destination + matchingWeights.time + matchingWeights.route;
  if (weightSum <= 0) {
    throw new Error('Matching weights must sum to a positive value.');
  }

  return {
    rootDir: ROOT_DIR,
    publicDir: path.join(ROOT_DIR, 'public'),
    nodeEnv,
    isProd,
    host: overrides.host || env.HOST || '0.0.0.0',
    port: overrides.port ?? parsePositiveInt(env.PORT, 3000, 'PORT', { min: 0, max: 65535 }),
    dbPath: overrides.dbPath || env.DB_PATH || path.join(ROOT_DIR, 'data', 'autoshare.db'),
    backupDir: overrides.backupDir || env.BACKUP_DIR || path.join(ROOT_DIR, 'data', 'backups'),
    seedDemoData: overrides.seedDemoData ?? parseBoolean(env.SEED_DEMO_DATA, !isProd),
    logLevel: overrides.logLevel || env.LOG_LEVEL || (nodeEnv === 'test' ? 'error' : 'info'),
    trustProxy: overrides.trustProxy ?? parseBoolean(env.TRUST_PROXY, isProd),
    secureCookies: overrides.secureCookies ?? parseBoolean(env.SECURE_COOKIES, isProd),
    allowedOrigins: (overrides.allowedOrigins || env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    auth: {
      sessionTtlMs: parsePositiveInt(env.SESSION_TTL_MS, 1000 * 60 * 60 * 24 * 7, 'SESSION_TTL_MS', { min: 60_000 }),
      // Default 6 keeps existing tests and demo passwords working; production deployments can set 8+.
      minPasswordLength: overrides.auth?.minPasswordLength ?? parsePositiveInt(env.AUTH_MIN_PASSWORD_LENGTH, 6, 'AUTH_MIN_PASSWORD_LENGTH', { min: 4, max: 128 }),
      scryptN: parsePositiveInt(env.SCRYPT_N, 16384, 'SCRYPT_N', { min: 1024, max: 131072 }),
      scryptR: parsePositiveInt(env.SCRYPT_R, 8, 'SCRYPT_R', { min: 1, max: 32 }),
      scryptP: parsePositiveInt(env.SCRYPT_P, 1, 'SCRYPT_P', { min: 1, max: 8 }),
      scryptKeyLen: 64,
    },
    http: {
      maxBodyBytes: parsePositiveInt(env.MAX_BODY_BYTES, 64 * 1024, 'MAX_BODY_BYTES', { min: 1024, max: 5 * 1024 * 1024 }),
      requestTimeoutMs: parsePositiveInt(env.REQUEST_TIMEOUT_MS, 15_000, 'REQUEST_TIMEOUT_MS', { min: 1000, max: 120_000 }),
      headersTimeoutMs: parsePositiveInt(env.HEADERS_TIMEOUT_MS, 10_000, 'HEADERS_TIMEOUT_MS', { min: 1000, max: 60_000 }),
      keepAliveTimeoutMs: parsePositiveInt(env.KEEP_ALIVE_TIMEOUT_MS, 5_000, 'KEEP_ALIVE_TIMEOUT_MS', { min: 1000, max: 120_000 }),
    },
    rateLimit: {
      enabled: overrides.rateLimit?.enabled ?? parseBoolean(env.RATE_LIMIT_ENABLED, nodeEnv !== 'test'),
      windowMs: parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000, 'RATE_LIMIT_WINDOW_MS', { min: 1000 }),
      maxRequests: parsePositiveInt(env.RATE_LIMIT_MAX_REQUESTS, 180, 'RATE_LIMIT_MAX_REQUESTS', { min: 1 }),
      authMaxRequests: parsePositiveInt(env.RATE_LIMIT_AUTH_MAX_REQUESTS, 20, 'RATE_LIMIT_AUTH_MAX_REQUESTS', { min: 1 }),
    },
    matching: {
      maxPickupDistanceKm: overrides.matching?.maxPickupDistanceKm ?? parsePositiveFloat(env.MAX_PICKUP_DISTANCE_KM, 1.5, 'MAX_PICKUP_DISTANCE_KM', { min: 0.05, max: 50 }),
      maxDestinationDistanceKm: overrides.matching?.maxDestinationDistanceKm ?? parsePositiveFloat(env.MAX_DESTINATION_DISTANCE_KM, 2.5, 'MAX_DESTINATION_DISTANCE_KM', { min: 0.05, max: 50 }),
      maxDepartureDiffMinutes: overrides.matching?.maxDepartureDiffMinutes ?? parsePositiveInt(env.MAX_DEPARTURE_DIFF_MINUTES, 20, 'MAX_DEPARTURE_DIFF_MINUTES', { min: 1, max: 240 }),
      maxDetourRatio: overrides.matching?.maxDetourRatio ?? parsePositiveFloat(env.MAX_DETOUR_RATIO, 1.45, 'MAX_DETOUR_RATIO', { min: 1.0, max: 5.0 }),
      minMatchScore: overrides.matching?.minMatchScore ?? parsePositiveFloat(env.MIN_MATCH_SCORE, 0.45, 'MIN_MATCH_SCORE', { min: 0, max: 1 }),
      minBearingCosine: overrides.matching?.minBearingCosine ?? parsePositiveFloat(env.MIN_BEARING_COSINE, 0.1, 'MIN_BEARING_COSINE', { min: -1, max: 1 }),
      gridCellSizeDeg: overrides.matching?.gridCellSizeDeg ?? parsePositiveFloat(env.GEO_GRID_CELL_DEG, 0.015, 'GEO_GRID_CELL_DEG', { min: 0.001, max: 1 }),
      roadFactor: overrides.matching?.roadFactor ?? parsePositiveFloat(env.ROAD_DISTANCE_FACTOR, 1.28, 'ROAD_DISTANCE_FACTOR', { min: 1.0, max: 3.0 }),
      avgSpeedKmh: overrides.matching?.avgSpeedKmh ?? parsePositiveFloat(env.AVG_AUTO_SPEED_KMH, 22, 'AVG_AUTO_SPEED_KMH', { min: 5, max: 80 }),
      weights: {
        pickup: matchingWeights.pickup / weightSum,
        destination: matchingWeights.destination / weightSum,
        time: matchingWeights.time / weightSum,
        route: matchingWeights.route / weightSum,
      },
    },
    fare: {
      currency: env.CURRENCY || 'INR',
      minBaseFare: parsePositiveFloat(env.MIN_BASE_FARE, 25, 'MIN_BASE_FARE', { min: 0, max: 1000 }),
      perKmRate: parsePositiveFloat(env.PER_KM_RATE, 15, 'PER_KM_RATE', { min: 1, max: 200 }),
      waitingRatePerMin: parsePositiveFloat(env.WAITING_RATE_PER_MIN, 2, 'WAITING_RATE_PER_MIN', { min: 0, max: 100 }),
      freeWaitingMinutes: parsePositiveInt(env.FREE_WAITING_MINUTES, 3, 'FREE_WAITING_MINUTES', { min: 0, max: 60 }),
      minTotalFare: 20,
      maxTotalFare: 5000,
    },
    jobs: {
      cleanupIntervalMs: overrides.jobs?.cleanupIntervalMs ?? parsePositiveInt(env.CLEANUP_INTERVAL_MS, 60_000, 'CLEANUP_INTERVAL_MS', { min: 5000 }),
      requestExpiryMs: parsePositiveInt(env.DEFAULT_REQUEST_EXPIRY_MS, 30 * 60_000, 'DEFAULT_REQUEST_EXPIRY_MS', { min: 60_000 }),
      dbBusyTimeoutMs: parsePositiveInt(env.DB_BUSY_TIMEOUT_MS, 5000, 'DB_BUSY_TIMEOUT_MS', { min: 100, max: 60_000 }),
    },
  };
}
