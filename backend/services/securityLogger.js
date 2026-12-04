const mongoose = require('mongoose');
const SecurityEvent = require('../models/SecurityEvent');

/**
 * Safely record a security event without ever logging passwords, tokens, or secrets.
 */
async function logSecurityEvent({ type, severity = 'warning', req = null, userId = null, detail = '' }) {
  try {
    if (mongoose.connection.readyState !== 1) return;
    const ip = req ? (req.ip || req.headers['x-forwarded-for'] || '').toString().slice(0, 64) : '';
    const path = req ? String(req.originalUrl || req.url || '').slice(0, 120) : '';
    await SecurityEvent.create({
      type,
      severity,
      ip,
      userId: userId ? String(userId) : (req?.user?.id ? String(req.user.id) : null),
      path,
      detail: String(detail || '').slice(0, 300),
    });
  } catch {
    // Never let security logging crash a request
  }
}

module.exports = { logSecurityEvent };
