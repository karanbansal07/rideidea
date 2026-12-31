import fs from 'node:fs';
import path from 'node:path';
import { Errors } from './errors.js';

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

export function getSecurityHeaders(config) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'geolocation=(self), camera=(), microphone=(), payment=()',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  };
  if (config?.isProd) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

export function sendJson(res, statusCode, data, extraHeaders = {}, config = null) {
  if (res.headersSent) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...getSecurityHeaders(config),
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

export function sendV1Success(res, statusCode, data, { meta = null, headers = {}, config = null } = {}) {
  const payload = { success: true, data, error: null };
  if (meta) payload.meta = meta;
  sendJson(res, statusCode, payload, headers, config);
}

export function sendV1Error(res, statusCode, code, message, { details = null, headers = {}, config = null } = {}) {
  sendJson(
    res,
    statusCode,
    {
      success: false,
      data: null,
      error: { code, message, ...(details ? { details } : {}) },
    },
    headers,
    config
  );
}

export function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    let settled = false;
    const chunks = [];

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        reject(Errors.payloadTooLarge());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Errors.badRequest('Request body must be a JSON object.', 'INVALID_JSON'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Errors.badRequest('Invalid JSON request body.', 'INVALID_JSON'));
      }
    });

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

export function getClientIp(req, trustProxy = false) {
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) {
      return fwd.split(',')[0].trim();
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

/**
 * Verifies same-origin for cookie-authenticated state-changing requests (CSRF mitigation).
 * Bearer-authenticated requests bypass origin checks because browsers do not auto-attach Authorization headers.
 */
export function verifyCsrf(req, config) {
  const method = req.method || 'GET';
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) return;
  if (!req.headers.cookie) return;

  const origin = req.headers.origin;
  if (!origin) return;

  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw Errors.forbidden('Invalid Origin header.', 'CSRF_FAILED');
  }

  const reqHost = req.headers.host || '';
  if (originHost === reqHost) return;
  if (config.allowedOrigins.includes(origin)) return;
  throw Errors.forbidden('Cross-site request blocked.', 'CSRF_FAILED');
}

/**
 * Bounded fixed-window rate limiter with automatic stale-entry cleanup.
 */
export class RateLimiter {
  constructor({ windowMs = 60_000, maxRequests = 180, maxEntries = 20_000 } = {}) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.maxEntries = maxEntries;
    this.buckets = new Map();
    this.lastSweep = Date.now();
  }

  check(key, customMax = null) {
    const now = Date.now();
    const limit = customMax ?? this.maxRequests;

    if (now - this.lastSweep > this.windowMs || this.buckets.size > this.maxEntries) {
      for (const [k, entry] of this.buckets) {
        if (entry.resetAt <= now) this.buckets.delete(k);
      }
      this.lastSweep = now;
    }

    let entry = this.buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, limit - entry.count);
    return {
      allowed: entry.count <= limit,
      limit,
      remaining,
      resetAt: entry.resetAt,
    };
  }

  clear() {
    this.buckets.clear();
  }
}

export function serveStaticFile(reqPath, res, publicDir, config) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(reqPath);
  } catch {
    res.writeHead(400, getSecurityHeaders(config));
    res.end('Bad Request');
    return;
  }

  const safePath = decodedPath === '/' ? '/index.html' : decodedPath;
  if (safePath.includes('\0')) {
    res.writeHead(403, getSecurityHeaders(config));
    res.end('Forbidden');
    return;
  }

  const resolvedRoot = path.resolve(publicDir);
  const resolved = path.resolve(resolvedRoot, `.${safePath}`);
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) {
    res.writeHead(403, getSecurityHeaders(config));
    res.end('Forbidden');
    return;
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT' && !path.extname(safePath)) {
        fs.readFile(path.join(resolvedRoot, 'index.html'), (idxErr, idxContent) => {
          if (idxErr) {
            res.writeHead(404, getSecurityHeaders(config));
            res.end('Not found');
            return;
          }
          res.writeHead(200, {
            'Content-Type': MIME_TYPES['.html'],
            'Cache-Control': 'no-cache',
            ...getSecurityHeaders(config),
          });
          res.end(idxContent);
        });
        return;
      }
      res.writeHead(404, getSecurityHeaders(config));
      res.end('Not found');
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const isAsset = ext === '.css' || ext === '.js' || ext === '.svg' || ext === '.png' || ext === '.ico';
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': config?.isProd && isAsset ? 'public, max-age=300' : 'no-cache',
      ...getSecurityHeaders(config),
    });
    res.end(content);
  });
}
