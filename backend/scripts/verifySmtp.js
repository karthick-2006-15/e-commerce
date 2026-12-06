#!/usr/bin/env node
/**
 * Diagnostic SMTP & network connectivity verification script.
 * Checks:
 * - Required SMTP environment variable presence (boolean only — NEVER prints values)
 * - DNS IPv4/IPv6 lookup for SMTP_HOST (or smtp.gmail.com)
 * - Independent IPv4 TCP connectivity on ports 587 and 465
 * - TLS 1.2+ handshake on port 465
 * - Nodemailer transporter.verify() authentication check
 *
 * NEVER sends an actual email and NEVER prints credentials.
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
const { runSmtpDiagnostics } = require('../services/emailService');

(async () => {
  const report = await runSmtpDiagnostics({ timeoutMs: 6000 });
  console.log(JSON.stringify(report, null, 2));

  if (report.ok) {
    const detail = report.activeProvider === 'brevo'
      ? 'provider=brevo, HTTPS API'
      : `provider=smtp, ${report.config.host}:${report.config.port}, secure=${report.config.secure}`;
    console.log(`✅ Email diagnostic PASSED (${detail}) in ${report.durationMs}ms.`);
    process.exit(0);
  } else {
    console.error(`❌ Email diagnostic FAILED [${report.diagnosis.code}]: ${report.diagnosis.recommendation}`);
    process.exit(1);
  }
})().catch((err) => {
  console.error(JSON.stringify({
    diagnostic: 'smtp_full_check_no_email_sent',
    ok: false,
    error: err?.message || 'Unexpected diagnostic error',
  }));
  process.exit(1);
});
