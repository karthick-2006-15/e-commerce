const rateLimit = require('express-rate-limit');
const { logSecurityEvent } = require('../services/securityLogger');

function makeLimiter({ windowMs, max, message, eventType = 'rate_limit_hit' }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      logSecurityEvent({ type: eventType, severity: 'warning', req, detail: `Rate limit exceeded (${max}/${Math.round(windowMs / 60000)}m)` });
      res.status(429).json({ success: false, message });
    },
  });
}

const globalApiLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 200,
  message: 'Too many requests. Please try again shortly.',
});

const authLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many authentication attempts. Please wait 15 minutes and try again.',
});

const checkoutLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many checkout requests. Please wait a moment and try again.',
});

const passwordResetLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: 'Too many password recovery attempts. Please wait 15 minutes and try again.',
});

const trackingLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many tracking requests. Please wait a few minutes and try again.',
});

module.exports = { globalApiLimiter, authLimiter, checkoutLimiter, passwordResetLimiter, trackingLimiter };
