const crypto = require('crypto');

function getRequestId(req, res) {
  const incoming = req?.headers?.['x-request-id'];
  const id = (incoming && /^[A-Za-z0-9._-]{4,64}$/.test(String(incoming).trim()))
    ? String(incoming).trim()
    : `chk-${crypto.randomBytes(5).toString('hex')}`;
  if (req) req.requestId = id;
  if (res && !res.headersSent) res.setHeader('X-Request-Id', id);
  return id;
}

function hashAttemptKey(key) {
  if (!key) return null;
  return crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 12);
}

function scrubSensitive(text) {
  return String(text || '')
    .replace(/rzp_(live|test)_[A-Za-z0-9]+/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/\b\d{10}\b/g, '[REDACTED_PHONE]')
    .slice(0, 300);
}

function classifyCheckoutError(err, statusCode = 500) {
  const msg = String(err?.error?.description || err?.message || '').toLowerCase();
  const code = String(err?.code || err?.name || '').toLowerCase();
  if (statusCode === 400 || statusCode === 422) return 'validation';
  if (statusCode === 401 || statusCode === 403) return 'auth';
  if (statusCode === 409) return 'conflict';
  if (statusCode === 504 || code.includes('timeout') || msg.includes('timed out') || msg.includes('timeout')) return 'timeout';
  if (statusCode === 503 || code.includes('mongo') || msg.includes('mongo') || msg.includes('database') || msg.includes('buffering')) return 'mongodb';
  if (msg.includes('shiprocket') || msg.includes('courier')) return 'shiprocket';
  if (msg.includes('razorpay') || msg.includes('payment gateway') || statusCode === 502) return 'razorpay';
  return 'server';
}

function logCheckoutEvent({
  requestId = null,
  sessionId = null,
  attemptKey = null,
  endpoint = '',
  method = 'POST',
  durationMs = 0,
  status = 200,
  errorCategory = 'ok',
  retried = false,
  timings = null,
  detail = null,
}) {
  if (process.env.NODE_ENV === 'test' && process.env.LOG_CHECKOUT_IN_TEST !== 'true') {
    return;
  }
  const entry = {
    ts: new Date().toISOString(),
    requestId,
    sessionId,
    attemptHash: hashAttemptKey(attemptKey),
    method,
    endpoint,
    status,
    durationMs: Math.round(Number(durationMs) || 0),
    errorCategory,
    retried: Boolean(retried),
    ...(timings ? { timings } : {}),
    ...(detail ? { detail: scrubSensitive(detail) } : {}),
  };
  const line = `[CHECKOUT_TELEMETRY] ${JSON.stringify(entry)}`;
  if (status >= 500 || errorCategory === 'timeout') console.error(line);
  else if (status >= 400) console.warn(line);
  else console.log(line);
}

module.exports = {
  getRequestId,
  hashAttemptKey,
  scrubSensitive,
  classifyCheckoutError,
  logCheckoutEvent,
};
