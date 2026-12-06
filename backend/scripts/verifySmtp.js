#!/usr/bin/env node
/**
 * Diagnostic SMTP verification script (runs Nodemailer transporter.verify() ONLY).
 * - Checks required SMTP environment variables.
 * - Validates port & SMTP_SECURE TLS settings.
 * - Verifies connectivity & authentication via transporter.verify().
 * - NEVER sends an actual email.
 * - NEVER prints credentials, passwords, or email addresses.
 *
 * Usage:
 *   npm run verify-smtp --prefix backend
 */
const path = require('path');
const dns = require('dns');

if (dns.getServers().every((s) => s === '127.0.0.1' || s === '::1')) {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
}

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const { getPublicSmtpSummary, verifySmtpConnection } = require('../services/emailService');

function getRemediationHint(result, summary) {
  if (result.ok) {
    return 'SMTP connection and authentication verified cleanly (no email was sent).';
  }
  if (result.errorCode === 'SMTP_NOT_CONFIGURED') {
    return `Set missing environment variable(s): ${(summary.missingVars || []).join(', ')}.`;
  }
  if (result.errorCode === 'SMTP_TLS_MISMATCH') {
    return 'Use SMTP_PORT=587 with SMTP_SECURE=false (STARTTLS), or SMTP_PORT=465 with SMTP_SECURE=true (SSL/TLS).';
  }
  if (result.errorCode === 'SMTP_AUTH_FAILED') {
    return 'Ensure SMTP_USER matches the exact Gmail account with 2-Step Verification enabled and SMTP_PASSWORD is its 16-character Google App Password (not your regular Gmail password).';
  }
  if (result.errorCode === 'SMTP_TIMEOUT' || result.errorCode === 'SMTP_CONNECTION_FAILED') {
    return 'Host could not reach SMTP port. If your cloud provider blocks outbound port 587, test SMTP_PORT=465 with SMTP_SECURE=true.';
  }
  return 'Inspect the errorCode and responseCode above to diagnose the SMTP server response.';
}

(async () => {
  const summary = getPublicSmtpSummary();
  const startedAt = Date.now();
  const result = await verifySmtpConnection();
  const durationMs = Date.now() - startedAt;
  const hint = getRemediationHint(result, summary);

  const report = {
    diagnostic: 'smtp_verify_only_no_email_sent',
    ok: Boolean(result.ok),
    durationMs,
    envCheck: {
      SMTP_HOST: summary.hasHost ? 'set' : 'MISSING',
      SMTP_PORT: summary.port,
      SMTP_SECURE: summary.secure,
      SMTP_USER: summary.hasUser ? 'set' : 'MISSING',
      SMTP_PASSWORD: summary.hasPassword ? 'set' : 'MISSING',
      EMAIL_FROM: summary.hasEmailFrom ? 'set' : 'defaulting to Swamy Bakery <SMTP_USER>',
    },
    transport: {
      host: summary.host,
      port: summary.port,
      secure: summary.secure,
      requireTLS: summary.requireTLS,
      ipFamily: summary.ipFamily,
    },
    warnings: summary.warnings,
    result: {
      ok: Boolean(result.ok),
      errorCode: result.errorCode || null,
      rawCode: result.rawCode || null,
      responseCode: result.responseCode || null,
      command: result.command || null,
      error: result.error || null,
    },
    hint,
  };

  console.log(JSON.stringify(report, null, 2));
  if (report.ok) {
    console.log(`✅ SMTP verification PASSED (${summary.host}:${summary.port}, secure=${summary.secure}) in ${durationMs}ms.`);
    process.exit(0);
  } else {
    console.error(`❌ SMTP verification FAILED (${report.result.errorCode || 'UNKNOWN'}): ${hint}`);
    process.exit(1);
  }
})().catch((err) => {
  console.error(JSON.stringify({
    diagnostic: 'smtp_verify_only_no_email_sent',
    ok: false,
    error: err?.message || 'Unexpected verification error',
  }));
  process.exit(1);
});
