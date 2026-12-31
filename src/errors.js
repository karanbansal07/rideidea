export class AppError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.expose = status < 500;
  }
}

export const Errors = {
  badRequest: (msg, code = 'BAD_REQUEST', details = null) => new AppError(400, code, msg, details),
  unauthorized: (msg = 'Please log in first.', code = 'UNAUTHORIZED') => new AppError(401, code, msg),
  forbidden: (msg = 'Forbidden.', code = 'FORBIDDEN') => new AppError(403, code, msg),
  notFound: (msg = 'Resource not found.', code = 'NOT_FOUND') => new AppError(404, code, msg),
  conflict: (msg, code = 'CONFLICT', details = null) => new AppError(409, code, msg, details),
  payloadTooLarge: (msg = 'Request payload too large.') => new AppError(413, 'PAYLOAD_TOO_LARGE', msg),
  rateLimited: (msg = 'Too many requests. Please try again later.') => new AppError(429, 'RATE_LIMITED', msg),
  unprocessable: (msg, code = 'INVALID_STATE_TRANSITION', details = null) => new AppError(422, code, msg, details),
  serviceUnavailable: (msg = 'Service temporarily unavailable.') => new AppError(503, 'SERVICE_UNAVAILABLE', msg),
};
