const nodemailer = require('nodemailer');
const axios = require('axios');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const tls = require('tls');
const Order = require('../models/Order');
const User = require('../models/User');

const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';
const BREVO_ACCOUNT_URL = 'https://api.brevo.com/v3/account';

const BRAND = {
  name: 'Swamy Bakery',
  tagline: 'Authentic Indian Snacks & Sweets · Est. 2000',
  location: 'Monday Market, Neyyoor, Kanniyakumari, Tamil Nadu 629802, India',
  supportEmail: 'swamybakery3@gmail.com',
  supportPhone: '+91 90807 29355',
  siteUrl: 'https://swamybakery.in',
  colors: {
    navy: '#1F2A44',
    warmWhite: '#FFFCF7',
    golden: '#C9962B',
    orangeRed: '#D9480F',
    cardBg: '#FFFFFF',
    subtleBg: '#F7F1E3',
    border: '#E6DEC8',
    mutedText: '#5B554C',
    footerText: '#7A7469',
    dangerBg: '#FFF5F5',
    dangerText: '#C92A2A',
    successBg: '#ECFDF3',
    successText: '#146C43',
  },
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

let _customTestSender = null;
let _testTransporterFactory = null;
let _testBrevoClient = null;
let _cachedTransporter = null;
let _cachedConfigSignature = null;

function setEmailTransportForTest(fn) {
  _customTestSender = typeof fn === 'function' ? fn : null;
}

function setTransporterFactoryForTest(fn) {
  _testTransporterFactory = typeof fn === 'function' ? fn : null;
  resetEmailTransporter();
}

function setBrevoClientForTest(client) {
  _testBrevoClient = client || null;
}

function resetEmailTransporter() {
  if (_cachedTransporter && typeof _cachedTransporter.close === 'function') {
    try { _cachedTransporter.close(); } catch {}
  }
  _cachedTransporter = null;
  _cachedConfigSignature = null;
}

function cleanEnv(val) {
  let s = String(val ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function parseBoolEnv(val, fallback) {
  const cleaned = cleanEnv(val).toLowerCase();
  if (cleaned === 'true' || cleaned === '1' || cleaned === 'yes') return true;
  if (cleaned === 'false' || cleaned === '0' || cleaned === 'no') return false;
  return fallback;
}

function normalizeEmailFrom(rawFrom, fallbackUser) {
  const cleaned = cleanEnv(rawFrom);
  if (!cleaned) {
    return fallbackUser
      ? `${BRAND.name} <${fallbackUser}>`
      : `${BRAND.name} <no-reply@swamybakery.in>`;
  }
  // If formatted as "Display Name user@domain.com" without angle brackets, wrap address in <...>
  if (!cleaned.includes('<') && !cleaned.includes('>')) {
    const match = cleaned.match(/^(.+?)\s+([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)$/);
    if (match) {
      return `${match[1].trim()} <${match[2].trim()}>`;
    }
  }
  return cleaned;
}

function normalizeSmtpPassword(rawPass, host) {
  const cleaned = cleanEnv(rawPass);
  if (!cleaned) return '';
  // Google displays 16-char App Passwords with whitespace ("abcd efgh ijkl mnop")
  if (/^smtp\.gmail\.com$|^smtp\.googlemail\.com$/i.test(String(host || '').trim())) {
    const compact = cleaned.replace(/[\s\u00A0]+/g, '');
    if (/^[a-z]{16}$/i.test(compact)) {
      return compact;
    }
  }
  return cleaned;
}

function getSmtpConfig() {
  const host = cleanEnv(process.env.SMTP_HOST);
  const rawPortStr = cleanEnv(process.env.SMTP_PORT);
  const rawPort = Number(rawPortStr || 587);
  const port = Number.isFinite(rawPort) && rawPort > 0 && rawPort <= 65535 ? Math.floor(rawPort) : 587;
  const secure = parseBoolEnv(process.env.SMTP_SECURE, port === 465);
  const user = cleanEnv(process.env.SMTP_USER);
  const pass = normalizeSmtpPassword(process.env.SMTP_PASSWORD, host);
  const hasExplicitEmailFrom = Boolean(cleanEnv(process.env.EMAIL_FROM));
  const from = normalizeEmailFrom(process.env.EMAIL_FROM, user);
  const isLocalHost = ['127.0.0.1', 'localhost', '::1'].includes(host.toLowerCase());
  const requireTLS = !secure && port === 587 && !isLocalHost;
  const rawFamily = Number(cleanEnv(process.env.SMTP_IP_FAMILY));
  // Default to IPv4 (family: 4) on remote hosts to avoid Docker/PaaS IPv6 egress blackholes (ENETUNREACH/ETIMEDOUT)
  const family = [4, 6].includes(rawFamily) ? rawFamily : (host === '::1' ? 6 : 4);
  const connectionTimeout = Math.max(1000, Number(cleanEnv(process.env.SMTP_CONNECTION_TIMEOUT_MS)) || 10000);
  const greetingTimeout = Math.max(1000, Number(cleanEnv(process.env.SMTP_GREETING_TIMEOUT_MS)) || 10000);
  const socketTimeout = Math.max(1000, Number(cleanEnv(process.env.SMTP_SOCKET_TIMEOUT_MS)) || 15000);

  const missingVars = [];
  if (!host) missingVars.push('SMTP_HOST');
  if (!user) missingVars.push('SMTP_USER');
  if (!pass) missingVars.push('SMTP_PASSWORD');

  const configWarnings = [];
  if (port === 587 && secure) {
    configWarnings.push('SMTP_PORT=587 requires SMTP_SECURE=false (STARTTLS); SMTP_SECURE=true causes SSL handshake failure on port 587.');
  }
  if (port === 465 && !secure) {
    configWarnings.push('SMTP_PORT=465 requires SMTP_SECURE=true (implicit TLS).');
  }
  if (user && !EMAIL_RE.test(user)) {
    configWarnings.push('SMTP_USER does not look like a valid email address.');
  }

  return {
    host,
    port,
    secure,
    requireTLS,
    family,
    user,
    pass,
    from,
    hasExplicitEmailFrom,
    connectionTimeout,
    greetingTimeout,
    socketTimeout,
    missingVars,
    configWarnings,
    configured: missingVars.length === 0,
  };
}

function parseSenderAddress(rawFrom, fallbackUser) {
  const normalized = normalizeEmailFrom(rawFrom, fallbackUser);
  const angleMatch = normalized.match(/^(.*?)\s*<([^<>@\s]+@[^<>@\s]+\.[^<>@\s]+)>$/);
  if (angleMatch) {
    const name = angleMatch[1].replace(/^["']|["']$/g, '').trim() || BRAND.name;
    const email = angleMatch[2].trim();
    const isPlaceholder = !cleanEnv(rawFrom) && !cleanEnv(fallbackUser);
    return { name, email, isPlaceholder };
  }
  if (EMAIL_RE.test(normalized)) {
    return { name: BRAND.name, email: normalized, isPlaceholder: false };
  }
  return { name: BRAND.name, email: '', isPlaceholder: true };
}

function getBrevoConfig() {
  const apiKey = cleanEnv(process.env.BREVO_API_KEY);
  const smtpUser = cleanEnv(process.env.SMTP_USER);
  const rawFrom = cleanEnv(process.env.EMAIL_FROM);
  const sender = parseSenderAddress(rawFrom, smtpUser);
  const timeoutMs = Math.max(1000, Number(cleanEnv(process.env.BREVO_TIMEOUT_MS)) || 10000);

  return {
    configured: Boolean(apiKey),
    apiKey,
    sender,
    hasSenderEmail: Boolean(sender.email && !sender.isPlaceholder && EMAIL_RE.test(sender.email)),
    hasExplicitEmailFrom: Boolean(rawFrom),
    timeoutMs,
  };
}

function getActiveEmailProvider() {
  if (getBrevoConfig().configured) return 'brevo';
  if (getSmtpConfig().configured) return 'smtp';
  return 'none';
}

function getPublicSmtpSummary() {
  const cfg = getSmtpConfig();
  const brevo = getBrevoConfig();
  const activeProvider = getActiveEmailProvider();
  const rawPass = cleanEnv(process.env.SMTP_PASSWORD);
  const isGmail = /^smtp\.gmail\.com$|^smtp\.googlemail\.com$/i.test(String(cfg.host || '').trim());
  const rawFrom = cleanEnv(process.env.EMAIL_FROM);
  const fromAddrMatch = rawFrom.match(/([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)/);
  const fromEmail = fromAddrMatch ? fromAddrMatch[1].toLowerCase() : null;
  const userEmail = cfg.user ? cfg.user.toLowerCase() : null;

  return {
    activeProvider,
    configured: activeProvider !== 'none',
    brevoConfigured: brevo.configured,
    brevoSenderConfigured: brevo.hasSenderEmail,
    smtpConfigured: cfg.configured,
    host: cfg.host || null,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: cfg.requireTLS,
    ipFamily: cfg.family,
    hasBrevoApiKey: brevo.configured,
    hasHost: Boolean(cfg.host),
    hasUser: Boolean(cfg.user),
    hasPassword: Boolean(cfg.pass),
    hasEmailFrom: cfg.hasExplicitEmailFrom,
    emailFromMatchesUser: !cfg.hasExplicitEmailFrom ? true : Boolean(fromEmail && userEmail && fromEmail === userEmail),
    portSecureCompatible: !((cfg.port === 587 && cfg.secure) || (cfg.port === 465 && !cfg.secure)),
    ...(isGmail && cfg.pass ? {
      gmailAppPasswordFormatValid: /^[a-z]{16}$/i.test(cfg.pass),
      gmailAppPasswordWhitespaceNormalized: rawPass !== cfg.pass,
    } : {}),
    missingVars: cfg.missingVars,
    warnings: cfg.configWarnings,
  };
}

function sanitizeBrevoError(err, apiKey = null) {
  let msg = String(err?.response?.data?.message || err?.message || err || 'Brevo API error');
  if (apiKey && apiKey.length >= 4) {
    msg = msg.split(apiKey).join('[REDACTED]');
  }
  return msg
    .replace(/xkeysib-[A-Za-z0-9_-]+/gi, '[REDACTED_KEY]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/\b\d{6}\b/g, '[REDACTED_OTP]');
}

function classifyBrevoError(err, apiKey = null) {
  const httpStatus = Number(err?.response?.status || 0) || null;
  const rawCode = err?.code ? String(err.code).toUpperCase() : null;
  const brevoCode = err?.response?.data?.code ? String(err.response.data.code) : null;
  const retryAfterHeader = err?.response?.headers?.['retry-after'];
  const retryAfter = retryAfterHeader ? Number(retryAfterHeader) || String(retryAfterHeader) : null;
  const safeDetail = sanitizeBrevoError(err, apiKey);

  if (httpStatus === 401 || httpStatus === 403 || brevoCode === 'unauthorized') {
    return {
      errorCode: 'BREVO_AUTH_FAILED',
      httpStatus,
      rawCode,
      brevoCode,
      retryAfter: null,
      message: 'Brevo API authentication failed. Verify BREVO_API_KEY in your environment variables.',
      detail: safeDetail,
    };
  }
  if (httpStatus === 429 || brevoCode === 'too_many_requests' || brevoCode === 'not_enough_credits') {
    return {
      errorCode: 'BREVO_RATE_LIMITED',
      httpStatus,
      rawCode,
      brevoCode,
      retryAfter,
      message: 'Brevo API rate limit or daily sending quota reached. Please try again later.',
      detail: safeDetail,
    };
  }
  if (rawCode === 'ECONNABORTED' || rawCode === 'ETIMEDOUT' || /timed?\s*out|timeout/i.test(safeDetail)) {
    return {
      errorCode: 'BREVO_TIMEOUT',
      httpStatus,
      rawCode,
      brevoCode,
      retryAfter: null,
      message: 'Brevo HTTPS API request timed out.',
      detail: safeDetail,
    };
  }
  if (httpStatus === 400 || httpStatus === 422) {
    return {
      errorCode: 'BREVO_INVALID_REQUEST',
      httpStatus,
      rawCode,
      brevoCode,
      retryAfter: null,
      message: brevoCode
        ? `Brevo rejected the email request (${brevoCode}). Verify EMAIL_FROM is a verified sender in Brevo.`
        : 'Brevo rejected the email request. Verify EMAIL_FROM is a verified sender in Brevo.',
      detail: safeDetail,
    };
  }
  if (httpStatus && httpStatus >= 500) {
    return {
      errorCode: 'BREVO_UPSTREAM_ERROR',
      httpStatus,
      rawCode,
      brevoCode,
      retryAfter: null,
      message: `Brevo email API returned temporary server error (${httpStatus}).`,
      detail: safeDetail,
    };
  }
  if (['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_NETWORK'].includes(rawCode)) {
    return {
      errorCode: 'BREVO_NETWORK_ERROR',
      httpStatus,
      rawCode,
      brevoCode,
      retryAfter: null,
      message: 'Unable to reach Brevo HTTPS API (api.brevo.com).',
      detail: safeDetail,
    };
  }
  return {
    errorCode: 'BREVO_SEND_FAILED',
    httpStatus,
    rawCode,
    brevoCode,
    retryAfter: null,
    message: 'Brevo email delivery failed.',
    detail: safeDetail,
  };
}

async function verifyBrevoConnection() {
  const brevo = getBrevoConfig();
  if (!brevo.configured) {
    return {
      ok: false,
      provider: 'brevo',
      configured: false,
      errorCode: 'BREVO_NOT_CONFIGURED',
      error: 'Brevo API is not configured (missing BREVO_API_KEY).',
    };
  }
  if (!brevo.hasSenderEmail) {
    return {
      ok: false,
      provider: 'brevo',
      configured: true,
      errorCode: 'BREVO_SENDER_MISSING',
      error: 'EMAIL_FROM must be set to a verified Brevo sender address (e.g. Swamy Bakery <your-email@gmail.com>).',
    };
  }
  if (
    process.env.NODE_ENV === 'test' &&
    !_testBrevoClient &&
    process.env.ALLOW_LIVE_EMAIL_IN_TEST !== 'true' &&
    process.env.ALLOW_LIVE_SMTP_IN_TEST !== 'true'
  ) {
    return {
      ok: false,
      provider: 'brevo',
      configured: true,
      skipped: true,
      errorCode: 'EMAIL_TEST_GUARD',
      error: 'Live Brevo API verification is disabled in test mode.',
    };
  }

  const startedAt = Date.now();
  const httpClient = _testBrevoClient || axios;
  try {
    const res = await httpClient.get(BREVO_ACCOUNT_URL, {
      headers: {
        'api-key': brevo.apiKey,
        Accept: 'application/json',
      },
      timeout: brevo.timeoutMs,
    });
    const status = Number(res?.status || 0);
    if (status < 200 || status >= 300) {
      return {
        ok: false,
        provider: 'brevo',
        configured: true,
        httpStatus: status || null,
        errorCode: 'BREVO_UNCONFIRMED_RESPONSE',
        durationMs: Date.now() - startedAt,
        error: `Unexpected Brevo verification HTTP status (${status}).`,
      };
    }
    return {
      ok: true,
      provider: 'brevo',
      configured: true,
      httpStatus: status,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const classified = classifyBrevoError(err, brevo.apiKey);
    const durationMs = Date.now() - startedAt;
    console.warn('[emailService:brevo:verify]', JSON.stringify({
      errorCode: classified.errorCode,
      httpStatus: classified.httpStatus,
      brevoCode: classified.brevoCode,
      rawCode: classified.rawCode,
      durationMs,
      message: classified.message,
    }));
    return {
      ok: false,
      provider: 'brevo',
      configured: true,
      errorCode: classified.errorCode,
      httpStatus: classified.httpStatus,
      brevoCode: classified.brevoCode,
      rawCode: classified.rawCode,
      durationMs,
      error: classified.message,
    };
  }
}

async function sendViaBrevo({ to, subject, html, text, replyTo }) {
  const brevo = getBrevoConfig();
  if (!brevo.configured) {
    return {
      sent: false,
      provider: 'brevo',
      errorCode: 'BREVO_NOT_CONFIGURED',
      error: 'Brevo API key is not configured.',
    };
  }
  if (!brevo.hasSenderEmail) {
    console.warn('[emailService:brevo:send]', JSON.stringify({
      errorCode: 'BREVO_SENDER_MISSING',
      hasExplicitEmailFrom: brevo.hasExplicitEmailFrom,
    }));
    return {
      sent: false,
      provider: 'brevo',
      errorCode: 'BREVO_SENDER_MISSING',
      missingVars: ['EMAIL_FROM'],
      error: 'EMAIL_FROM must include a verified Brevo sender email address.',
    };
  }

  const replyParsed = parseSenderAddress(replyTo || BRAND.supportEmail, '');
  const payload = {
    sender: {
      name: brevo.sender.name || BRAND.name,
      email: brevo.sender.email,
    },
    to: [{ email: to }],
    ...(replyParsed.email ? { replyTo: { email: replyParsed.email, name: BRAND.name } } : {}),
    subject,
    ...(html ? { htmlContent: html } : {}),
    textContent: text,
  };

  const startedAt = Date.now();
  const httpClient = _testBrevoClient || axios;
  try {
    const res = await httpClient.post(BREVO_SEND_URL, payload, {
      headers: {
        'api-key': brevo.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      timeout: brevo.timeoutMs,
    });

    const status = Number(res?.status || 0);
    const messageId = res?.data?.messageId || (Array.isArray(res?.data?.messageIds) ? res.data.messageIds[0] : null);
    const durationMs = Date.now() - startedAt;

    // Strictly require 2xx acceptance AND a confirmed messageId from Brevo
    if (status < 200 || status >= 300 || !messageId) {
      console.error('[emailService:brevo:send]', JSON.stringify({
        errorCode: 'BREVO_UNCONFIRMED_RESPONSE',
        httpStatus: status || null,
        hasMessageId: Boolean(messageId),
        durationMs,
      }));
      return {
        sent: false,
        provider: 'brevo',
        httpStatus: status || null,
        errorCode: 'BREVO_UNCONFIRMED_RESPONSE',
        durationMs,
        error: 'Brevo API did not confirm email acceptance with a messageId.',
      };
    }

    return {
      sent: true,
      provider: 'brevo',
      httpStatus: status,
      messageId: String(messageId),
      durationMs,
    };
  } catch (err) {
    const classified = classifyBrevoError(err, brevo.apiKey);
    const durationMs = Date.now() - startedAt;
    console.error('[emailService:brevo:send]', JSON.stringify({
      errorCode: classified.errorCode,
      httpStatus: classified.httpStatus,
      brevoCode: classified.brevoCode,
      rawCode: classified.rawCode,
      retryAfter: classified.retryAfter,
      durationMs,
      message: classified.message,
    }));
    return {
      sent: false,
      provider: 'brevo',
      errorCode: classified.errorCode,
      httpStatus: classified.httpStatus,
      brevoCode: classified.brevoCode,
      rawCode: classified.rawCode,
      retryAfter: classified.retryAfter,
      durationMs,
      error: classified.message,
    };
  }
}

async function verifyEmailConnection() {
  if (getBrevoConfig().configured) {
    return verifyBrevoConnection();
  }
  const smtpRes = await verifySmtpConnection();
  return { provider: 'smtp', ...smtpRes };
}

function sanitizeSmtpError(err, cfg = null) {
  let msg = String(err?.message || err || 'SMTP error');
  if (cfg?.pass) {
    msg = msg.split(cfg.pass).join('[REDACTED]');
    const b64Pass = Buffer.from(cfg.pass, 'utf8').toString('base64');
    if (b64Pass.length >= 6) msg = msg.split(b64Pass).join('[REDACTED]');
  }
  if (cfg?.user && cfg?.pass) {
    const authPlain = Buffer.from(`\u0000${cfg.user}\u0000${cfg.pass}`, 'utf8').toString('base64');
    msg = msg.split(authPlain).join('[REDACTED]');
  }
  msg = msg.replace(/(AUTH\s+(?:PLAIN|LOGIN)\s+)[^\s\r\n]+/gi, '$1[REDACTED]');
  return msg;
}

function classifySmtpError(err, cfg = null) {
  const code = String(err?.code || '').toUpperCase();
  const responseCode = Number(err?.responseCode || 0) || null;
  const command = err?.command ? String(err.command) : null;
  const safeMsg = sanitizeSmtpError(err, cfg);

  if (
    /wrong version number|ssl3_get_record|tls_validate_record_header|self-signed certificate|unable to verify the first certificate/i.test(safeMsg)
  ) {
    return {
      errorCode: 'SMTP_TLS_MISMATCH',
      rawCode: code || null,
      responseCode,
      command,
      message: 'SMTP TLS handshake failed. Use SMTP_PORT=587 with SMTP_SECURE=false (STARTTLS) or SMTP_PORT=465 with SMTP_SECURE=true.',
      detail: safeMsg,
    };
  }
  if (
    code === 'EAUTH' ||
    responseCode === 535 ||
    responseCode === 534 ||
    responseCode === 530 ||
    /invalid login|authentication failed|username and password not accepted|badcredentials/i.test(safeMsg)
  ) {
    return {
      errorCode: 'SMTP_AUTH_FAILED',
      rawCode: code || null,
      responseCode,
      command,
      message: 'SMTP authentication failed. Verify SMTP_USER and SMTP_PASSWORD (for Gmail, use a 16-character Google App Password).',
      detail: safeMsg,
    };
  }
  if (code === 'ETIMEDOUT' || /timed?\s*out|timeout|greeting never received/i.test(safeMsg)) {
    return {
      errorCode: 'SMTP_TIMEOUT',
      rawCode: code || null,
      responseCode,
      command,
      message: `SMTP server connection timed out (${cfg?.host || 'unknown'}:${cfg?.port || 587}). If outbound port 587 is blocked by your host, try SMTP_PORT=465 with SMTP_SECURE=true.`,
      detail: safeMsg,
    };
  }
  if (['ECONNECTION', 'ECONNREFUSED', 'ENOTFOUND', 'ESOCKET', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET'].includes(code)) {
    return {
      errorCode: 'SMTP_CONNECTION_FAILED',
      rawCode: code || null,
      responseCode,
      command,
      message: `Unable to reach SMTP host (${cfg?.host || 'unknown'}:${cfg?.port || 587}).`,
      detail: safeMsg,
    };
  }
  return {
    errorCode: 'SMTP_SEND_FAILED',
    rawCode: code || null,
    responseCode,
    command,
    message: safeMsg || 'Email delivery failed',
    detail: safeMsg,
  };
}

function buildConfigSignature(cfg) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([cfg.host, cfg.port, cfg.secure, cfg.requireTLS, cfg.family, cfg.user, cfg.pass, cfg.connectionTimeout, cfg.greetingTimeout, cfg.socketTimeout]))
    .digest('hex');
}

function createTransporter(cfg = getSmtpConfig()) {
  if (!cfg.configured) return null;

  const sig = buildConfigSignature(cfg);
  if (_cachedTransporter && _cachedConfigSignature === sig) {
    return _cachedTransporter;
  }

  resetEmailTransporter();

  const isLocalHost = ['127.0.0.1', 'localhost', '::1'].includes(String(cfg.host || '').toLowerCase());
  const transportOptions = {
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    family: cfg.family,
    ...(cfg.requireTLS ? { requireTLS: true } : {}),
    ...(!isLocalHost ? { tls: { minVersion: 'TLSv1.2', servername: cfg.host } } : {}),
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
    connectionTimeout: cfg.connectionTimeout,
    greetingTimeout: cfg.greetingTimeout,
    socketTimeout: cfg.socketTimeout,
    pool: false,
  };

  const factory = _testTransporterFactory || nodemailer.createTransport.bind(nodemailer);
  _cachedTransporter = factory(transportOptions);
  _cachedConfigSignature = sig;
  return _cachedTransporter;
}

async function verifySmtpConnection() {
  const cfg = getSmtpConfig();
  if (!cfg.configured) {
    return {
      ok: false,
      configured: false,
      errorCode: 'SMTP_NOT_CONFIGURED',
      missingVars: cfg.missingVars,
      error: `SMTP email service is not configured (missing: ${cfg.missingVars.join(', ')}).`,
    };
  }

  if (process.env.NODE_ENV === 'test' && !_testTransporterFactory && process.env.ALLOW_LIVE_SMTP_IN_TEST !== 'true') {
    return {
      ok: false,
      configured: true,
      skipped: true,
      errorCode: 'SMTP_TEST_GUARD',
      error: 'Live SMTP verification is disabled in test mode.',
    };
  }

  const startedAt = Date.now();
  try {
    const transporter = createTransporter(cfg);
    if (!transporter || typeof transporter.verify !== 'function') {
      return {
        ok: false,
        configured: true,
        errorCode: 'SMTP_TRANSPORT_INVALID',
        error: 'SMTP transport could not be initialized.',
      };
    }
    await transporter.verify();
    return {
      ok: true,
      configured: true,
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      requireTLS: cfg.requireTLS,
      ipFamily: cfg.family,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const classified = classifySmtpError(err, cfg);
    const durationMs = Date.now() - startedAt;
    resetEmailTransporter();
    console.warn('[emailService:verify]', JSON.stringify({
      errorCode: classified.errorCode,
      rawCode: classified.rawCode,
      responseCode: classified.responseCode,
      command: classified.command,
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      requireTLS: cfg.requireTLS,
      durationMs,
      message: classified.message,
    }));
    return {
      ok: false,
      configured: true,
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      errorCode: classified.errorCode,
      rawCode: classified.rawCode,
      responseCode: classified.responseCode,
      command: classified.command,
      durationMs,
      error: classified.message,
    };
  }
}

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h1|h2|h3|h4|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function sendMail({ to, subject, html, text, replyTo } = {}) {
  const recipient = String(to || '').trim();
  if (!recipient || !EMAIL_RE.test(recipient)) {
    return { sent: false, errorCode: 'INVALID_RECIPIENT', error: 'Valid recipient email address is required' };
  }
  const cleanSubject = String(subject || '').replace(/[\r\n]+/g, ' ').trim();
  if (!cleanSubject) {
    return { sent: false, errorCode: 'INVALID_SUBJECT', error: 'Email subject is required' };
  }

  const brevoCfg = getBrevoConfig();
  const cfg = getSmtpConfig();
  const plainText = text ? String(text) : stripHtmlToText(html);

  if (_customTestSender) {
    try {
      const res = await _customTestSender({
        to: recipient,
        from: cfg.from,
        replyTo: replyTo || BRAND.supportEmail,
        subject: cleanSubject,
        html,
        text: plainText,
      });
      if (res && typeof res === 'object') return res;
      return { sent: true, messageId: `test-${Date.now()}` };
    } catch (err) {
      const classified = classifySmtpError(err, cfg);
      return { sent: false, errorCode: classified.errorCode, error: classified.message };
    }
  }

  // Provider selection: use Brevo HTTPS API whenever BREVO_API_KEY is configured; otherwise fall back to Nodemailer SMTP
  if (brevoCfg.configured) {
    if (
      process.env.NODE_ENV === 'test' &&
      !_testBrevoClient &&
      process.env.ALLOW_LIVE_EMAIL_IN_TEST !== 'true' &&
      process.env.ALLOW_LIVE_SMTP_IN_TEST !== 'true'
    ) {
      return {
        sent: false,
        provider: 'brevo',
        skipped: true,
        errorCode: 'EMAIL_TEST_GUARD',
        error: 'Live Brevo email sending is disabled during automated tests.',
      };
    }
    return sendViaBrevo({
      to: recipient,
      subject: cleanSubject,
      html,
      text: plainText,
      replyTo,
    });
  }

  if (
    process.env.NODE_ENV === 'test' &&
    !_testTransporterFactory &&
    process.env.ALLOW_LIVE_EMAIL_IN_TEST !== 'true' &&
    process.env.ALLOW_LIVE_SMTP_IN_TEST !== 'true'
  ) {
    return {
      sent: false,
      provider: 'smtp',
      skipped: true,
      errorCode: 'SMTP_TEST_GUARD',
      error: 'Live SMTP sending is disabled during automated tests.',
    };
  }

  if (!cfg.configured) {
    console.warn('[emailService:send]', JSON.stringify({
      provider: 'none',
      errorCode: 'SMTP_NOT_CONFIGURED',
      missingVars: cfg.missingVars,
    }));
    return {
      sent: false,
      provider: 'none',
      errorCode: 'SMTP_NOT_CONFIGURED',
      missingVars: cfg.missingVars,
      error: `Email service is not configured (set BREVO_API_KEY + EMAIL_FROM, or SMTP variables: ${cfg.missingVars.join(', ')})`,
    };
  }

  const startedAt = Date.now();
  try {
    const transporter = createTransporter(cfg);
    const info = await transporter.sendMail({
      from: cfg.from,
      to: recipient,
      replyTo: replyTo || BRAND.supportEmail,
      subject: cleanSubject,
      text: plainText,
      html,
    });
    return { sent: true, provider: 'smtp', messageId: info?.messageId || null, durationMs: Date.now() - startedAt };
  } catch (err) {
    const classified = classifySmtpError(err, cfg);
    const durationMs = Date.now() - startedAt;
    if (['SMTP_AUTH_FAILED', 'SMTP_CONNECTION_FAILED', 'SMTP_TLS_MISMATCH'].includes(classified.errorCode)) {
      resetEmailTransporter();
    }
    console.error('[emailService:send]', JSON.stringify({
      provider: 'smtp',
      errorCode: classified.errorCode,
      rawCode: classified.rawCode,
      responseCode: classified.responseCode,
      command: classified.command,
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      requireTLS: cfg.requireTLS,
      durationMs,
      message: classified.message,
    }));
    return {
      sent: false,
      provider: 'smtp',
      errorCode: classified.errorCode,
      rawCode: classified.rawCode,
      responseCode: classified.responseCode,
      command: classified.command,
      durationMs,
      error: classified.message,
    };
  }
}

// ── HTML & FORMATTING HELPERS ─────────────────────────────────
function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInr(amount) {
  const num = Number(amount || 0);
  if (!Number.isFinite(num)) return '₹0';
  return `₹${Math.round(num).toLocaleString('en-IN')}`;
}

function formatOrderDate(dateVal) {
  try {
    const d = dateVal ? new Date(dateVal) : new Date();
    return d.toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return '';
  }
}

function wrapBrandedEmail(title, bodyHtml, { preheader = '', badgeText = '' } = {}) {
  const c = BRAND.colors;
  const safeTitle = escapeHtml(title);
  const safePreheader = escapeHtml(preheader || `${title} — ${BRAND.name}`);
  const badgeHtml = badgeText
    ? `<div style="display:inline-block;background:${c.golden};color:${c.navy};font-size:11px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;padding:4px 10px;border-radius:999px;margin-bottom:10px;">${escapeHtml(badgeText)}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="x-apple-disable-message-reformatting" />
  <title>${safeTitle} — ${BRAND.name}</title>
  <style>
    @media only screen and (max-width: 600px) {
      .sb-outer { padding: 12px !important; }
      .sb-body { padding: 20px 16px !important; }
      .sb-header { padding: 18px 16px !important; }
      .sb-title { font-size: 19px !important; }
      .sb-otp { font-size: 24px !important; letter-spacing: 6px !important; }
      .sb-btn { display: block !important; width: 100% !important; box-sizing: border-box !important; text-align: center !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:${c.warmWhite};font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:${c.navy};-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${safePreheader}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:${c.warmWhite};">
    <tr>
      <td align="center" class="sb-outer" style="padding:24px 16px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;background-color:${c.cardBg};border:1px solid ${c.border};border-radius:16px;overflow:hidden;">
          <tr>
            <td class="sb-header" style="background-color:${c.navy};padding:22px 28px;border-bottom:4px solid ${c.golden};">
              <div style="font-size:22px;font-weight:700;color:${c.warmWhite};letter-spacing:0.3px;">${BRAND.name}</div>
              <div style="font-size:12px;color:#F5EEE0;opacity:0.9;margin-top:4px;">${BRAND.tagline}</div>
            </td>
          </tr>
          <tr>
            <td class="sb-body" style="padding:28px;">
              ${badgeHtml}
              <h1 class="sb-title" style="margin:0 0 14px;font-size:21px;line-height:1.3;color:${c.navy};font-weight:700;">${safeTitle}</h1>
              ${bodyHtml}
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:24px;border-top:1px solid ${c.border};">
                <tr>
                  <td style="padding-top:18px;font-size:12px;line-height:1.65;color:${c.footerText};">
                    <strong style="color:${c.navy};">Need help with your order or account?</strong><br />
                    Email us at <a href="mailto:${BRAND.supportEmail}" style="color:${c.orangeRed};text-decoration:none;font-weight:600;">${BRAND.supportEmail}</a>
                    or call / WhatsApp <strong style="color:${c.navy};">${BRAND.supportPhone}</strong>.<br />
                    ${BRAND.name}, ${BRAND.location}<br />
                    <a href="${BRAND.siteUrl}" style="color:${c.golden};text-decoration:none;font-weight:600;">swamybakery.in</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// ── PASSWORD RESET & SECURITY EMAILS ──────────────────────────
function formatCustomerGreetingName(name, { isAdmin = false } = {}) {
  if (isAdmin) return null;
  const raw = String(name || '').trim();
  if (!raw || /\badmin\b/i.test(raw)) return null;
  const firstToken = raw.split(/\s+/)[0].replace(/[^A-Za-z0-9'.-]/g, '');
  if (!firstToken) return null;
  return firstToken.charAt(0).toUpperCase() + firstToken.slice(1);
}

async function sendPasswordResetOtpEmail({ to, name, otp, expiresMinutes = 5, isAdmin = false }) {
  const c = BRAND.colors;
  const firstName = formatCustomerGreetingName(name, { isAdmin });
  const greetingText = firstName ? `Hi ${firstName},` : 'Hi there,';
  const greetingHtml = firstName ? `Hi <strong>${escapeHtml(firstName)}</strong>,` : 'Hi there,';
  const safeOtp = escapeHtml(otp);
  const subject = 'Swamy Bakery — Your Password Reset Verification Code';
  const text = [
    greetingText,
    '',
    'Use this verification code to reset your Swamy Bakery password:',
    '',
    `${otp}`,
    '',
    `This code is valid for ${expiresMinutes} minutes and can only be used once. If you did not request this, you can safely ignore this email.`,
    '',
    `Need help? Contact ${BRAND.supportEmail} or ${BRAND.supportPhone}.`,
  ].join('\n');

  const html = wrapBrandedEmail(
    'Password Reset Verification Code',
    `
      <p style="font-size:14px;line-height:1.65;margin:0 0 12px;color:${c.navy};">${greetingHtml}</p>
      <p style="font-size:14px;line-height:1.65;margin:0 0 18px;color:${c.mutedText};">
        Use this verification code to reset your Swamy Bakery password:
      </p>
      <div style="background-color:${c.subtleBg};border:2px dashed ${c.golden};border-radius:12px;padding:18px 16px;text-align:center;margin:0 0 18px;">
        <div class="sb-otp" style="font-size:30px;font-weight:800;letter-spacing:8px;color:${c.navy};font-family:'Courier New',Courier,monospace;">${safeOtp}</div>
      </div>
      <p style="font-size:13px;line-height:1.6;color:${c.mutedText};margin:0;">
        This code is valid for <strong style="color:${c.navy};">${Number(expiresMinutes)} minutes</strong> and can only be used once. If you didn&rsquo;t request this, you can safely ignore this email.
      </p>
    `,
    { preheader: `Your Swamy Bakery verification code is ${otp}. Valid for ${expiresMinutes} minutes.` }
  );

  return sendMail({ to, subject, html, text });
}

async function sendPasswordChangedEmail({ to, name, action = 'changed', isAdmin = false }) {
  const c = BRAND.colors;
  const firstName = formatCustomerGreetingName(name, { isAdmin });
  const greetingText = firstName ? `Hi ${firstName},` : 'Hi there,';
  const greetingHtml = firstName ? `Hi <strong>${escapeHtml(firstName)}</strong>,` : 'Hi there,';
  const label = action === 'reset' ? 'reset' : 'changed';
  const subject = `Swamy Bakery — Your Password Was ${label === 'reset' ? 'Reset' : 'Changed'}`;
  const text = [
    greetingText,
    '',
    `This is a confirmation that your Swamy Bakery account password was successfully ${label}.`,
    '',
    'For your security, all previous login sessions have been signed out. Please log in using your new password.',
    '',
    `If you did not make this change, contact Swamy Bakery at ${BRAND.supportEmail} or ${BRAND.supportPhone}.`,
  ].join('\n');

  const html = wrapBrandedEmail(
    'Password Security Confirmation',
    `
      <p style="font-size:14px;line-height:1.65;margin:0 0 12px;color:${c.navy};">${greetingHtml}</p>
      <p style="font-size:14px;line-height:1.65;margin:0 0 14px;color:${c.mutedText};">
        Your Swamy Bakery account password was successfully <strong style="color:${c.navy};">${escapeHtml(label)}</strong>.
      </p>
      <p style="font-size:13px;line-height:1.6;color:${c.mutedText};margin:0;">
        Existing login sessions have been signed out. Please log in again using your new password. If you did not make this change, please contact us at <strong>${BRAND.supportEmail}</strong> or <strong>${BRAND.supportPhone}</strong>.
      </p>
    `,
    { preheader: `Your Swamy Bakery account password was ${label}.` }
  );

  return sendMail({ to, subject, html, text });
}

// ── ORDER EMAIL HELPERS & TEMPLATES ───────────────────────────
function getCustomerDisplayName(order) {
  const full = `${order?.address?.firstName || ''} ${order?.address?.lastName || ''}`.trim();
  if (full) return full;
  if (order?.guestInfo?.name) return String(order.guestInfo.name).trim();
  return 'Valued Customer';
}

async function resolveOrderRecipient(order) {
  const directEmail = String(order?.address?.email || order?.guestInfo?.email || '').trim();
  if (directEmail && EMAIL_RE.test(directEmail)) {
    return { email: directEmail, name: getCustomerDisplayName(order) };
  }
  const hasExplicitEmptyCheckoutEmail =
    Boolean(order?.address && Object.prototype.hasOwnProperty.call(order.address, 'email')) &&
    !String(order.address.email || '').trim();
  if (hasExplicitEmptyCheckoutEmail) {
    return { email: null, name: getCustomerDisplayName(order) };
  }
  if (order?.userId) {
    try {
      const user = await User.findById(order.userId, 'email name').lean();
      if (user?.email && EMAIL_RE.test(String(user.email).trim())) {
        return {
          email: String(user.email).trim(),
          name: getCustomerDisplayName(order) !== 'Valued Customer'
            ? getCustomerDisplayName(order)
            : (user.name || 'Valued Customer'),
        };
      }
    } catch {}
  }
  return { email: null, name: getCustomerDisplayName(order) };
}

function buildOrderItemsHtml(order) {
  const c = BRAND.colors;
  const items = Array.isArray(order?.items) ? order.items : [];
  if (!items.length) return '';

  const rows = items.map((item) => {
    const qty = Number(item.qty || 1);
    const weight = item.weight ? ` (${escapeHtml(item.weight)})` : '';
    const linePrice = Number(item.price || 0) * qty;
    return `
      <tr>
        <td style="padding:10px 8px;border-bottom:1px solid ${c.border};font-size:13px;color:${c.navy};">
          <strong>${escapeHtml(item.name || 'Item')}</strong><span style="color:${c.mutedText};">${weight}</span>
        </td>
        <td align="center" style="padding:10px 6px;border-bottom:1px solid ${c.border};font-size:13px;color:${c.mutedText};white-space:nowrap;">×${qty}</td>
        <td align="right" style="padding:10px 8px;border-bottom:1px solid ${c.border};font-size:13px;color:${c.navy};font-weight:600;white-space:nowrap;">${formatInr(linePrice)}</td>
      </tr>`;
  }).join('');

  const subtotal = Number(order?.subtotal ?? 0);
  const discount = Number(order?.discount ?? 0);
  const deliveryCharge = Number(order?.deliveryCharge ?? 0);
  const total = Number(order?.total ?? Math.max(0, subtotal - discount + deliveryCharge));

  const discountRow = discount > 0
    ? `<tr>
         <td colspan="2" style="padding:6px 8px;font-size:13px;color:${c.successText};">Discount${order.couponCode ? ` (${escapeHtml(order.couponCode)})` : ''}</td>
         <td align="right" style="padding:6px 8px;font-size:13px;color:${c.successText};font-weight:600;">-${formatInr(discount)}</td>
       </tr>`
    : '';

  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:16px 0;border:1px solid ${c.border};border-radius:10px;overflow:hidden;border-collapse:separate;">
      <thead>
        <tr style="background-color:${c.subtleBg};">
          <th align="left" style="padding:10px 8px;font-size:12px;color:${c.navy};text-transform:uppercase;letter-spacing:0.4px;border-bottom:1px solid ${c.border};">Item</th>
          <th align="center" style="padding:10px 6px;font-size:12px;color:${c.navy};text-transform:uppercase;letter-spacing:0.4px;border-bottom:1px solid ${c.border};">Qty</th>
          <th align="right" style="padding:10px 8px;font-size:12px;color:${c.navy};text-transform:uppercase;letter-spacing:0.4px;border-bottom:1px solid ${c.border};">Price</th>
        </tr>
      </thead>
      <tbody>
        ${rows}
        <tr>
          <td colspan="2" style="padding:8px 8px 4px;font-size:13px;color:${c.mutedText};">Subtotal</td>
          <td align="right" style="padding:8px 8px 4px;font-size:13px;color:${c.navy};">${formatInr(subtotal)}</td>
        </tr>
        ${discountRow}
        <tr>
          <td colspan="2" style="padding:4px 8px 8px;font-size:13px;color:${c.mutedText};">Delivery</td>
          <td align="right" style="padding:4px 8px 8px;font-size:13px;color:${deliveryCharge === 0 ? c.successText : c.navy};font-weight:${deliveryCharge === 0 ? '600' : '400'};">${deliveryCharge === 0 ? 'FREE' : formatInr(deliveryCharge)}</td>
        </tr>
        <tr style="background-color:${c.subtleBg};">
          <td colspan="2" style="padding:10px 8px;font-size:15px;font-weight:700;color:${c.navy};border-top:1px solid ${c.border};">Total Paid</td>
          <td align="right" style="padding:10px 8px;font-size:15px;font-weight:700;color:${c.orangeRed};border-top:1px solid ${c.border};">${formatInr(total)}</td>
        </tr>
      </tbody>
    </table>`;
}

function buildOrderAddressHtml(order) {
  const c = BRAND.colors;
  const a = order?.address;
  if (!a) return '';
  const name = `${a.firstName || ''} ${a.lastName || ''}`.trim();
  const lines = [
    name,
    [a.house, a.line1, a.line2, a.area].filter(Boolean).join(', '),
    [a.city, a.state, a.pincode].filter(Boolean).join(', '),
    a.phone ? `Phone: ${a.phone}` : '',
  ].filter(Boolean);

  if (!lines.length) return '';
  return `
    <div style="background-color:${c.warmWhite};border:1px solid ${c.border};border-radius:10px;padding:14px 16px;margin:14px 0;">
      <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:${c.golden};margin-bottom:6px;">Delivery Address</div>
      <div style="font-size:13px;line-height:1.6;color:${c.navy};">${lines.map(escapeHtml).join('<br />')}</div>
    </div>`;
}

function buildTrackingBoxHtml(order) {
  const c = BRAND.colors;
  if (!order?.awbCode && !order?.courierName) return '';
  return `
    <div style="background-color:${c.subtleBg};border-left:4px solid ${c.golden};border-radius:8px;padding:13px 16px;margin:14px 0;">
      <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;color:${c.navy};margin-bottom:6px;">Shipment Tracking Details</div>
      ${order.courierName ? `<div style="font-size:13px;color:${c.navy};margin-bottom:3px;"><strong>Courier Partner:</strong> ${escapeHtml(order.courierName)}</div>` : ''}
      ${order.awbCode ? `<div style="font-size:13px;color:${c.navy};"><strong>AWB / Tracking No.:</strong> <span style="font-family:'Courier New',Courier,monospace;font-weight:700;">${escapeHtml(order.awbCode)}</span></div>` : ''}
    </div>`;
}

function buildOrderItemsText(order) {
  const items = Array.isArray(order?.items) ? order.items : [];
  const itemLines = items.map((i) => {
    const qty = Number(i.qty || 1);
    const weight = i.weight ? ` (${i.weight})` : '';
    return `  - ${i.name || 'Item'}${weight} × ${qty}: ${formatInr(Number(i.price || 0) * qty)}`;
  });
  const delivery = Number(order?.deliveryCharge ?? 0) === 0 ? 'FREE' : formatInr(order.deliveryCharge);
  const lines = [
    'Order Summary:',
    ...itemLines,
    `Subtotal: ${formatInr(order?.subtotal ?? 0)}`,
  ];
  if (Number(order?.discount || 0) > 0) {
    lines.push(`Discount${order.couponCode ? ` (${order.couponCode})` : ''}: -${formatInr(order.discount)}`);
  }
  lines.push(`Delivery: ${delivery}`);
  lines.push(`Total: ${formatInr(order?.total ?? 0)}`);
  return lines.join('\n');
}

function buildOrderCtaButton(label = 'View Your Orders') {
  const c = BRAND.colors;
  return `
    <div style="margin:20px 0 6px;text-align:center;">
      <a href="${BRAND.siteUrl}/#myorders" class="sb-btn" style="display:inline-block;background-color:${c.orangeRed};color:${c.warmWhite};font-size:14px;font-weight:700;text-decoration:none;padding:12px 26px;border-radius:10px;">
        ${escapeHtml(label)}
      </a>
    </div>`;
}

function buildOrderEmailContent(order, eventType, recipientName) {
  const c = BRAND.colors;
  const safeName = escapeHtml(recipientName || 'Valued Customer');
  const orderId = escapeHtml(order.orderId);
  const paymentId = order?.payment?.razorpay_payment_id ? escapeHtml(order.payment.razorpay_payment_id) : null;
  const orderDate = formatOrderDate(order.paymentTimestamp || order.createdAt);

  if (eventType === 'confirmed') {
    const subject = `Swamy Bakery — Order Confirmed (#${order.orderId})`;
    const text = [
      `Hi ${recipientName},`,
      '',
      `Thank you for ordering from Swamy Bakery! Your payment has been verified and Order #${order.orderId} is confirmed.`,
      paymentId ? `Payment Reference: ${order.payment.razorpay_payment_id}` : '',
      orderDate ? `Order Date: ${orderDate}` : '',
      '',
      buildOrderItemsText(order),
      '',
      'Our kitchen in Monday Market, Neyyoor will freshly prepare and pack your snacks with care.',
      `Track your order anytime at: ${BRAND.siteUrl}/#myorders`,
      '',
      `Support: ${BRAND.supportEmail} | ${BRAND.supportPhone}`,
    ].filter(Boolean).join('\n');

    const html = wrapBrandedEmail(
      `Order Confirmed — #${order.orderId}`,
      `
        <p style="font-size:14px;line-height:1.65;margin:0 0 12px;color:${c.navy};">Hi <strong>${safeName}</strong>,</p>
        <p style="font-size:14px;line-height:1.65;margin:0 0 16px;color:${c.mutedText};">
          Thank you for shopping with Swamy Bakery! Your payment has been verified and your order is now confirmed. We are preparing your fresh snacks in small batches.
        </p>
        <div style="background-color:${c.subtleBg};border-radius:10px;padding:12px 16px;margin:0 0 14px;font-size:13px;color:${c.navy};">
          <div><strong>Order ID:</strong> #${orderId}</div>
          ${orderDate ? `<div style="margin-top:4px;"><strong>Order Date:</strong> ${escapeHtml(orderDate)}</div>` : ''}
          ${paymentId ? `<div style="margin-top:4px;"><strong>Payment ID:</strong> <span style="font-family:'Courier New',Courier,monospace;">${paymentId}</span></div>` : ''}
        </div>
        ${buildOrderItemsHtml(order)}
        ${buildOrderAddressHtml(order)}
        ${buildTrackingBoxHtml(order)}
        ${buildOrderCtaButton('Track Your Order')}
      `,
      { preheader: `Payment verified! Order #${order.orderId} (${formatInr(order.total)}) is confirmed.`, badgeText: 'Payment Verified' }
    );
    return { subject, html, text };
  }

  if (eventType === 'shipped' || eventType === 'out_for_delivery') {
    const isOutForDelivery = eventType === 'out_for_delivery';
    const headline = isOutForDelivery ? `Order On the Way — #${order.orderId}` : `Order Shipped — #${order.orderId}`;
    const subject = isOutForDelivery
      ? `Swamy Bakery — Your Order #${order.orderId} Is Out for Delivery`
      : `Swamy Bakery — Your Order #${order.orderId} Has Been Shipped`;
    const intro = isOutForDelivery
      ? `Great news! Your Swamy Bakery order #${order.orderId} has been dispatched and is on its way to you.`
      : `Great news! Your freshly packed Swamy Bakery order #${order.orderId} has been shipped.`;

    const text = [
      `Hi ${recipientName},`,
      '',
      intro,
      order.courierName ? `Courier Partner: ${order.courierName}` : '',
      order.awbCode ? `Tracking / AWB Number: ${order.awbCode}` : '',
      '',
      buildOrderItemsText(order),
      '',
      `Track your order: ${BRAND.siteUrl}/#myorders`,
      `Support: ${BRAND.supportEmail} | ${BRAND.supportPhone}`,
    ].filter(Boolean).join('\n');

    const html = wrapBrandedEmail(
      headline,
      `
        <p style="font-size:14px;line-height:1.65;margin:0 0 12px;color:${c.navy};">Hi <strong>${safeName}</strong>,</p>
        <p style="font-size:14px;line-height:1.65;margin:0 0 16px;color:${c.mutedText};">${escapeHtml(intro)}</p>
        ${buildTrackingBoxHtml(order)}
        ${buildOrderItemsHtml(order)}
        ${buildOrderAddressHtml(order)}
        ${buildOrderCtaButton('Track Shipment')}
      `,
      {
        preheader: `Order #${order.orderId} is on its way${order.awbCode ? ` (AWB: ${order.awbCode})` : ''}.`,
        badgeText: isOutForDelivery ? 'Out for Delivery' : 'Order Shipped',
      }
    );
    return { subject, html, text };
  }

  if (eventType === 'delivered') {
    const subject = `Swamy Bakery — Order #${order.orderId} Delivered`;
    const text = [
      `Hi ${recipientName},`,
      '',
      `Your Swamy Bakery order #${order.orderId} has been delivered! We hope you enjoy your freshly made snacks.`,
      '',
      buildOrderItemsText(order),
      '',
      'Storage tip: Keep your snacks in a cool, dry, airtight container to preserve freshness and crunch.',
      `Shop again anytime at ${BRAND.siteUrl}`,
      `Support: ${BRAND.supportEmail} | ${BRAND.supportPhone}`,
    ].join('\n');

    const html = wrapBrandedEmail(
      `Order Delivered — #${order.orderId}`,
      `
        <p style="font-size:14px;line-height:1.65;margin:0 0 12px;color:${c.navy};">Hi <strong>${safeName}</strong>,</p>
        <p style="font-size:14px;line-height:1.65;margin:0 0 16px;color:${c.mutedText};">
          Your Swamy Bakery order <strong style="color:${c.navy};">#${orderId}</strong> has been delivered! We hope you enjoy every bite of our authentic Kanniyakumari snacks.
        </p>
        <div style="background-color:${c.successBg};border-left:4px solid ${c.successText};border-radius:8px;padding:12px 16px;margin:0 0 14px;font-size:13px;color:${c.successText};">
          <strong>Freshness Tip:</strong> Store in a cool, dry, airtight container for lasting crunch and flavor.
        </div>
        ${buildOrderItemsHtml(order)}
        ${buildOrderCtaButton('Order Again')}
      `,
      { preheader: `Order #${order.orderId} has been delivered. Enjoy your Swamy Bakery snacks!`, badgeText: 'Delivered' }
    );
    return { subject, html, text };
  }

  if (eventType === 'cancelled') {
    const refundProcessed = order?.payment?.refund_status === 'processed';
    const refundId = order?.payment?.refund_id ? escapeHtml(order.payment.refund_id) : null;
    const isPaid = order?.payment?.status === 'paid' || Boolean(order?.payment?.razorpay_payment_id);

    const subject = `Swamy Bakery — Order #${order.orderId} Cancelled`;
    let refundText = '';
    let refundHtml = '';
    if (refundProcessed) {
      refundText = `A full refund of ${formatInr(order.total)} has been initiated${refundId ? ` (Refund ID: ${order.payment.refund_id})` : ''}. It typically reflects in your original payment method within 5–7 business days.`;
      refundHtml = `
        <div style="background-color:${c.subtleBg};border-left:4px solid ${c.golden};border-radius:8px;padding:13px 16px;margin:14px 0;font-size:13px;color:${c.navy};">
          <strong>Refund Initiated:</strong> ${formatInr(order.total)} has been refunded to your original payment method${refundId ? ` (Refund ID: <span style="font-family:'Courier New',Courier,monospace;">${refundId}</span>)` : ''}. Please allow 5–7 business days for your bank to post the credit.
        </div>`;
    } else if (isPaid) {
      refundText = `If you were charged for this order (${formatInr(order.total)}), our support team will process your refund shortly. Please reach out to ${BRAND.supportEmail} or ${BRAND.supportPhone} with Order #${order.orderId} if you need assistance.`;
      refundHtml = `
        <div style="background-color:${c.subtleBg};border-left:4px solid ${c.golden};border-radius:8px;padding:13px 16px;margin:14px 0;font-size:13px;color:${c.navy};">
          <strong>Refund Support:</strong> If your payment of ${formatInr(order.total)} was captured, our team will assist with your refund. Contact us at <strong>${BRAND.supportEmail}</strong> or <strong>${BRAND.supportPhone}</strong> with Order #${orderId}.
        </div>`;
    }

    const text = [
      `Hi ${recipientName},`,
      '',
      `Your Swamy Bakery order #${order.orderId} has been cancelled.`,
      refundText,
      '',
      buildOrderItemsText(order),
      '',
      `Questions? Contact ${BRAND.supportEmail} or ${BRAND.supportPhone}.`,
    ].filter(Boolean).join('\n');

    const html = wrapBrandedEmail(
      `Order Cancelled — #${order.orderId}`,
      `
        <p style="font-size:14px;line-height:1.65;margin:0 0 12px;color:${c.navy};">Hi <strong>${safeName}</strong>,</p>
        <p style="font-size:14px;line-height:1.65;margin:0 0 14px;color:${c.mutedText};">
          This email confirms that your Swamy Bakery order <strong style="color:${c.navy};">#${orderId}</strong> has been cancelled.
        </p>
        ${refundHtml}
        ${buildOrderItemsHtml(order)}
        ${buildOrderCtaButton('Visit Swamy Bakery')}
      `,
      { preheader: `Order #${order.orderId} has been cancelled.`, badgeText: 'Order Cancelled' }
    );
    return { subject, html, text };
  }

  return null;
}

const SUPPORTED_ORDER_EMAIL_EVENTS = new Set(['confirmed', 'shipped', 'out_for_delivery', 'delivered', 'cancelled']);

/**
 * Send a deduplicated, non-fatal transactional email for a supported order lifecycle event.
 * Uses Order.notifiedStatuses with atomic findOneAndUpdate so webhook retries or concurrent
 * requests never trigger duplicate customer emails.
 */
async function sendOrderStatusEmail(order, explicitEvent = null) {
  if (!order || !order.orderId) {
    return { sent: false, skipped: true, reason: 'Missing order' };
  }

  const eventType = String(explicitEvent || order.status || '').toLowerCase();
  if (!SUPPORTED_ORDER_EMAIL_EVENTS.has(eventType)) {
    return { sent: false, skipped: true, reason: `No email template for status "${eventType}"` };
  }

  // Strictly enforce verified payment before EVER sending an order confirmation email
  if (eventType === 'confirmed') {
    const isPaid = order.payment?.status === 'paid';
    const isNotPending = String(order.status || '').toLowerCase() !== 'pending';
    if (!isPaid || !isNotPending) {
      return { sent: false, skipped: true, reason: 'Order confirmation email requires verified paid status' };
    }
  }

  const { email, name } = await resolveOrderRecipient(order);
  if (!email) {
    return { sent: false, skipped: true, reason: 'No valid recipient email on order' };
  }

  const marker = `email:${eventType}`;

  // Atomic deduplication claim against Order.notifiedStatuses
  let claimedDoc;
  try {
    claimedDoc = await Order.findOneAndUpdate(
      { orderId: order.orderId, notifiedStatuses: { $ne: marker } },
      { $addToSet: { notifiedStatuses: marker } },
      { returnDocument: 'after' }
    );
  } catch (err) {
    console.error(`[emailService] Failed to claim email marker ${marker} for ${order.orderId}:`, err.message);
    return { sent: false, errorCode: 'DEDUPE_CLAIM_FAILED', error: err.message };
  }

  if (!claimedDoc) {
    return { sent: false, deduplicated: true, marker };
  }

  const content = buildOrderEmailContent(order, eventType, name);
  if (!content) {
    await Order.updateOne({ orderId: order.orderId }, { $pull: { notifiedStatuses: marker } }).catch(() => {});
    return { sent: false, skipped: true, reason: 'Unsupported email template' };
  }

  const res = await sendMail({
    to: email,
    subject: content.subject,
    html: content.html,
    text: content.text,
  });

  // Release claim on transient failure so a later retry after SMTP recovery can still deliver
  if (!res.sent) {
    await Order.updateOne({ orderId: order.orderId }, { $pull: { notifiedStatuses: marker } }).catch(() => {});
  }

  return { ...res, eventType, marker, to: email };
}

async function sendOrderConfirmationEmail(order) {
  return sendOrderStatusEmail(order, 'confirmed');
}

async function sendOrderShippedEmail(order) {
  const status = String(order?.status || '').toLowerCase() === 'out_for_delivery'
    ? 'out_for_delivery'
    : 'shipped';
  return sendOrderStatusEmail(order, status);
}

async function sendOrderDeliveredEmail(order) {
  return sendOrderStatusEmail(order, 'delivered');
}

async function sendOrderCancelledEmail(order) {
  return sendOrderStatusEmail(order, 'cancelled');
}

/**
 * Fire-and-forget asynchronous dispatcher for order emails.
 * Never throws and never blocks payment confirmation or order status persistence.
 */
function dispatchOrderEmailAsync(order, explicitEvent = null) {
  setImmediate(() => {
    sendOrderStatusEmail(order, explicitEvent).catch((err) => {
      console.error(`[emailService] Async order email error (${order?.orderId || 'unknown'}):`, err?.message || err);
    });
  });
}

function probeDns(host, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    if (!host) {
      return resolve({ ok: false, ipv4Count: 0, ipv6Count: 0, error: 'Missing host', durationMs: 0 });
    }
    if (net.isIP(host)) {
      return resolve({
        ok: true,
        ipv4Count: net.isIPv4(host) ? 1 : 0,
        ipv6Count: net.isIPv6(host) ? 1 : 0,
        ipv4Sample: net.isIPv4(host) ? host : null,
        durationMs: 0,
      });
    }
    let settled = false;
    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...out, durationMs: Date.now() - startedAt });
    };
    const timer = setTimeout(() => finish({ ok: false, code: 'ETIMEDOUT', error: 'DNS lookup timed out', ipv4Count: 0, ipv6Count: 0 }), timeoutMs);
    if (timer.unref) timer.unref();

    Promise.allSettled([
      dns.promises.resolve4(host),
      dns.promises.resolve6(host),
    ]).then(([r4, r6]) => {
      const v4 = r4.status === 'fulfilled' && Array.isArray(r4.value) ? r4.value : [];
      const v6 = r6.status === 'fulfilled' && Array.isArray(r6.value) ? r6.value : [];
      if (v4.length > 0 || v6.length > 0) {
        finish({
          ok: true,
          ipv4Count: v4.length,
          ipv6Count: v6.length,
          ipv4Sample: v4[0] || null,
          error: v4.length === 0 && r4.status === 'rejected' ? r4.reason?.code || r4.reason?.message : null,
        });
      } else {
        const err = r4.status === 'rejected' ? r4.reason : r6.reason;
        finish({
          ok: false,
          ipv4Count: 0,
          ipv6Count: 0,
          code: err?.code || 'DNS_FAILED',
          error: err?.message || 'DNS resolution failed',
        });
      }
    }).catch((err) => finish({ ok: false, ipv4Count: 0, ipv6Count: 0, code: err?.code || 'DNS_FAILED', error: err?.message }));
  });
}

function probeTcpPort(host, port, { family = 4, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    if (!host) return resolve({ reachable: false, port, code: 'NO_HOST', durationMs: 0 });
    let settled = false;
    let banner = '';
    const socket = net.createConnection({ host, port, family });

    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      resolve({ port, ...out, durationMs: Date.now() - startedAt });
    };

    const timer = setTimeout(() => {
      finish({ reachable: false, code: 'ETIMEDOUT', error: `TCP connect to port ${port} timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    if (timer.unref) timer.unref();

    socket.on('connect', () => {
      // On port 587 wait briefly for SMTP 220 banner; on port 465 (implicit TLS) TCP connect itself proves reachability
      if (port === 465) {
        return finish({ reachable: true, banner: null });
      }
      const bannerTimer = setTimeout(() => finish({ reachable: true, banner: banner.trim() || null }), 1200);
      if (bannerTimer.unref) bannerTimer.unref();
      socket.once('data', (chunk) => {
        clearTimeout(bannerTimer);
        banner = chunk.toString('utf8').split(/\r?\n/)[0].slice(0, 120);
        finish({ reachable: true, banner });
      });
    });

    socket.on('error', (err) => {
      finish({ reachable: false, code: err?.code || 'TCP_ERROR', error: err?.message || 'TCP connection failed' });
    });
  });
}

function probeTlsHandshake(host, port = 465, { family = 4, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    if (!host) return resolve({ ok: false, port, code: 'NO_HOST', durationMs: 0 });
    let settled = false;
    const isIp = Boolean(net.isIP(host));
    const socket = tls.connect({
      host,
      port,
      family,
      minVersion: 'TLSv1.2',
      ...(!isIp ? { servername: host } : {}),
    });

    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      resolve({ port, ...out, durationMs: Date.now() - startedAt });
    };

    const timer = setTimeout(() => {
      finish({ ok: false, code: 'ETIMEDOUT', error: `TLS handshake on port ${port} timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    if (timer.unref) timer.unref();

    socket.once('secureConnect', () => {
      finish({
        ok: true,
        authorized: Boolean(socket.authorized),
        protocol: typeof socket.getProtocol === 'function' ? socket.getProtocol() : null,
        authorizationError: socket.authorizationError || null,
      });
    });

    socket.on('error', (err) => {
      finish({ ok: false, code: err?.code || 'TLS_ERROR', error: err?.message || 'TLS handshake failed' });
    });
  });
}

function classifyDiagnosticsOutcome({ summary, brevoVerify, dnsCheck, tcp587, tcp465, tls465, smtpVerify }) {
  // Primary provider: Brevo HTTPS API (port 443)
  if (summary.activeProvider === 'brevo') {
    if (!summary.brevoSenderConfigured) {
      return {
        code: 'BREVO_SENDER_MISSING',
        category: 'configuration',
        recommendation: 'Set EMAIL_FROM to a verified Brevo sender (e.g. Swamy Bakery <your-verified-email@gmail.com>) and redeploy.',
      };
    }
    if (brevoVerify?.ok) {
      return {
        code: 'OK',
        category: 'healthy',
        recommendation: 'Brevo HTTPS API authenticated cleanly over port 443 (no email sent). Ready to send OTP and order emails.',
      };
    }
    return {
      code: brevoVerify?.errorCode || 'BREVO_VERIFY_FAILED',
      category: brevoVerify?.errorCode === 'BREVO_AUTH_FAILED' ? 'credentials' : 'brevo_api',
      recommendation: brevoVerify?.error || 'Inspect checks.brevoVerify for the exact Brevo API error.',
    };
  }

  if (!summary.smtpConfigured) {
    return {
      code: 'ENV_MISSING',
      category: 'configuration',
      recommendation: `Missing email configuration: set BREVO_API_KEY + EMAIL_FROM (recommended for PaaS) or SMTP vars (${summary.missingVars.join(', ')}).`,
    };
  }
  if (!summary.portSecureCompatible) {
    return {
      code: 'TLS_CONFIG_MISMATCH',
      category: 'configuration',
      recommendation: 'Use SMTP_PORT=587 with SMTP_SECURE=false (STARTTLS), or SMTP_PORT=465 with SMTP_SECURE=true (SSL/TLS).',
    };
  }
  if (dnsCheck && !dnsCheck.ok) {
    return {
      code: 'DNS_FAILED',
      category: 'network_dns',
      recommendation: `Container failed to resolve ${summary.host} (${dnsCheck.code || 'DNS_FAILED'}). Check hosting DNS/egress networking.`,
    };
  }
  if (tcp587 && tcp465 && !tcp587.reachable && !tcp465.reachable) {
    return {
      code: 'HOSTING_BLOCKS_SMTP_PORTS',
      category: 'hosting_network_restriction',
      recommendation: 'Both outbound SMTP ports 587 and 465 are blocked/unreachable from this hosting runtime. Direct Gmail SMTP cannot work here — switch to an HTTPS transactional email API (e.g. Brevo, Resend, or SendGrid over port 443).',
    };
  }
  if (summary.port === 587 && tcp587 && !tcp587.reachable && tcp465?.reachable) {
    return {
      code: 'PORT_587_BLOCKED_TRY_465',
      category: 'hosting_network_restriction',
      recommendation: 'Outbound port 587 is blocked from this host, but port 465 is reachable. Change Flarelax env vars to SMTP_PORT=465 and SMTP_SECURE=true, then redeploy.',
    };
  }
  if (summary.port === 465 && tcp465 && !tcp465.reachable && tcp587?.reachable) {
    return {
      code: 'PORT_465_BLOCKED_TRY_587',
      category: 'hosting_network_restriction',
      recommendation: 'Outbound port 465 is blocked from this host, but port 587 is reachable. Change Flarelax env vars to SMTP_PORT=587 and SMTP_SECURE=false, then redeploy.',
    };
  }
  if (smtpVerify?.ok) {
    return {
      code: 'OK',
      category: 'healthy',
      recommendation: 'SMTP DNS, TCP, TLS, and Nodemailer authentication all succeeded (no email sent).',
    };
  }
  if (smtpVerify?.errorCode === 'SMTP_AUTH_FAILED') {
    return {
      code: 'GMAIL_AUTH_FAILED',
      category: 'credentials',
      recommendation: 'Network and TLS succeeded, but Gmail rejected authentication (535). Confirm SMTP_USER is the exact Gmail account with 2-Step Verification enabled and regenerate/re-enter the 16-character Google App Password in SMTP_PASSWORD.',
    };
  }
  if (smtpVerify?.errorCode === 'SMTP_TLS_MISMATCH' || (tls465 && summary.port === 465 && !tls465.ok)) {
    return {
      code: 'TLS_HANDSHAKE_FAILED',
      category: 'tls',
      recommendation: 'TLS handshake failed. Verify SMTP_PORT=587 with SMTP_SECURE=false or SMTP_PORT=465 with SMTP_SECURE=true.',
    };
  }
  return {
    code: smtpVerify?.errorCode || 'SMTP_VERIFY_FAILED',
    category: 'smtp',
    recommendation: smtpVerify?.error || 'Inspect checks.smtpVerify for the exact SMTP error.',
  };
}

/**
 * Comprehensive zero-email SMTP & network diagnostic for Flarelax runtime & CLI.
 * Tests env presence (boolean only), DNS, IPv4 TCP 587 & 465, TLS handshake, and Nodemailer verify().
 * NEVER sends an email and NEVER returns or logs credentials.
 */
async function runSmtpDiagnostics({
  timeoutMs = 5000,
  probes = null,
} = {}) {
  const startedAt = Date.now();
  const cfg = getSmtpConfig();
  const brevoCfg = getBrevoConfig();
  const summary = getPublicSmtpSummary();
  const targetHost = cfg.host || 'smtp.gmail.com';
  const ipFamily = cfg.family || 4;

  const dnsProbeFn = probes?.dns || ((h) => probeDns(h, timeoutMs));
  const tcpProbeFn = probes?.tcp || ((h, p) => probeTcpPort(h, p, { family: ipFamily, timeoutMs }));
  const tlsProbeFn = probes?.tls || ((h, p) => probeTlsHandshake(h, p, { family: ipFamily, timeoutMs }));
  const verifyFn = probes?.verify || verifySmtpConnection;
  const brevoVerifyFn = probes?.brevoVerify || verifyBrevoConnection;

  const brevoVerify = brevoCfg.configured
    ? await brevoVerifyFn()
    : { ok: false, provider: 'brevo', configured: false, skipped: true, errorCode: 'BREVO_NOT_CONFIGURED', error: null };

  const dnsCheck = await dnsProbeFn(targetHost);
  const [tcp587, tcp465] = dnsCheck.ok
    ? await Promise.all([tcpProbeFn(targetHost, 587), tcpProbeFn(targetHost, 465)])
    : [
        { port: 587, reachable: false, skipped: true, reason: 'DNS resolution failed', durationMs: 0 },
        { port: 465, reachable: false, skipped: true, reason: 'DNS resolution failed', durationMs: 0 },
      ];

  const tls465 = tcp465.reachable
    ? await tlsProbeFn(targetHost, 465)
    : { port: 465, ok: false, skipped: true, reason: 'TCP port 465 unreachable', durationMs: 0 };

  const smtpVerify = brevoCfg.configured
    ? { ok: false, configured: cfg.configured, skipped: true, errorCode: 'BYPASSED_BY_BREVO', error: 'Brevo HTTPS API is active; SMTP is fallback only.' }
    : await verifyFn();

  const diagnosis = classifyDiagnosticsOutcome({ summary, brevoVerify, dnsCheck, tcp587, tcp465, tls465, smtpVerify });
  const overallOk = summary.activeProvider === 'brevo' ? Boolean(brevoVerify?.ok) : Boolean(smtpVerify?.ok);

  return {
    diagnostic: 'smtp_full_check_no_email_sent',
    activeProvider: summary.activeProvider,
    ok: overallOk,
    timestamp: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    runtime: {
      nodeVersion: process.version,
      nodeEnv: process.env.NODE_ENV || 'development',
    },
    envPresence: {
      BREVO_API_KEY: summary.hasBrevoApiKey,
      EMAIL_FROM: summary.hasEmailFrom,
      SMTP_HOST: summary.hasHost,
      SMTP_PORT: Boolean(cleanEnv(process.env.SMTP_PORT)),
      SMTP_SECURE: Boolean(cleanEnv(process.env.SMTP_SECURE)),
      SMTP_USER: summary.hasUser,
      SMTP_PASSWORD: summary.hasPassword,
    },
    config: {
      activeProvider: summary.activeProvider,
      configured: summary.configured,
      brevoConfigured: summary.brevoConfigured,
      brevoSenderConfigured: summary.brevoSenderConfigured,
      smtpConfigured: summary.smtpConfigured,
      host: summary.host,
      port: summary.port,
      secure: summary.secure,
      requireTLS: summary.requireTLS,
      ipFamily: summary.ipFamily,
      portSecureCompatible: summary.portSecureCompatible,
      emailFromMatchesUser: summary.emailFromMatchesUser,
      ...(summary.gmailAppPasswordFormatValid !== undefined ? {
        gmailAppPasswordFormatValid: summary.gmailAppPasswordFormatValid,
        gmailAppPasswordWhitespaceNormalized: summary.gmailAppPasswordWhitespaceNormalized,
      } : {}),
      missingVars: summary.missingVars,
      warnings: summary.warnings,
    },
    checks: {
      brevoVerify: {
        ok: Boolean(brevoVerify?.ok),
        configured: Boolean(brevoVerify?.configured),
        skipped: Boolean(brevoVerify?.skipped),
        httpStatus: brevoVerify?.httpStatus || null,
        errorCode: brevoVerify?.errorCode || null,
        brevoCode: brevoVerify?.brevoCode || null,
        rawCode: brevoVerify?.rawCode || null,
        durationMs: brevoVerify?.durationMs ?? null,
        error: brevoVerify?.error || null,
      },
      dns: dnsCheck,
      tcp587,
      tcp465,
      tls465,
      smtpVerify: {
        ok: Boolean(smtpVerify?.ok),
        configured: Boolean(smtpVerify?.configured),
        skipped: Boolean(smtpVerify?.skipped),
        errorCode: smtpVerify?.errorCode || null,
        rawCode: smtpVerify?.rawCode || null,
        responseCode: smtpVerify?.responseCode || null,
        command: smtpVerify?.command || null,
        durationMs: smtpVerify?.durationMs ?? null,
        error: smtpVerify?.error || null,
      },
    },
    diagnosis,
  };
}

module.exports = {
  BRAND,
  BREVO_SEND_URL,
  BREVO_ACCOUNT_URL,
  getSmtpConfig,
  getBrevoConfig,
  getActiveEmailProvider,
  getPublicSmtpSummary,
  parseSenderAddress,
  createTransporter,
  verifySmtpConnection,
  verifyBrevoConnection,
  verifyEmailConnection,
  runSmtpDiagnostics,
  probeDns,
  probeTcpPort,
  probeTlsHandshake,
  classifyDiagnosticsOutcome,
  resetEmailTransporter,
  sanitizeSmtpError,
  sanitizeBrevoError,
  classifySmtpError,
  classifyBrevoError,
  wrapBrandedEmail,
  sendViaBrevo,
  sendMail,
  sendPasswordResetOtpEmail,
  sendPasswordChangedEmail,
  sendOrderStatusEmail,
  sendOrderConfirmationEmail,
  sendOrderShippedEmail,
  sendOrderDeliveredEmail,
  sendOrderCancelledEmail,
  dispatchOrderEmailAsync,
  setEmailTransportForTest,
  setTransporterFactoryForTest,
  setBrevoClientForTest,
};
