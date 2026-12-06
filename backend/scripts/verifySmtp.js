#!/usr/bin/env node
/**
 * Diagnostic SMTP verification script (does NOT send any email and NEVER prints credentials).
 * Usage: node backend/scripts/verifySmtp.js
 */
const path = require('path');
const dns = require('dns');

if (dns.getServers().every((s) => s === '127.0.0.1' || s === '::1')) {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
}

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const { getPublicSmtpSummary, verifySmtpConnection } = require('../services/emailService');

(async () => {
  const summary = getPublicSmtpSummary();
  const startedAt = Date.now();
  const result = await verifySmtpConnection();
  const durationMs = Date.now() - startedAt;

  console.log(JSON.stringify({
    diagnostic: 'smtp_verify_only_no_email_sent',
    durationMs,
    config: summary,
    result,
  }, null, 2));

  process.exit(result.ok ? 0 : 1);
})().catch((err) => {
  console.error(JSON.stringify({
    diagnostic: 'smtp_verify_only_no_email_sent',
    ok: false,
    error: err?.message || 'Unexpected verification error',
  }));
  process.exit(1);
});
