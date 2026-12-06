const Razorpay = require('razorpay');
const crypto = require('crypto');

function cleanEnvValue(val) {
  let s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Resolve active Razorpay configuration based on RAZORPAY_MODE ('test' | 'live').
 * Defaults to 'test' so live payments are never activated accidentally.
 */
function getRazorpayConfig() {
  const mode = cleanEnvValue(process.env.RAZORPAY_MODE || 'test').toLowerCase() === 'live'
    ? 'live'
    : 'test';

  const keyId = cleanEnvValue(
    mode === 'live'
      ? (process.env.RAZORPAY_LIVE_KEY_ID || process.env.RAZORPAY_KEY_ID)
      : (process.env.RAZORPAY_TEST_KEY_ID || process.env.RAZORPAY_KEY_ID)
  );

  const keySecret = cleanEnvValue(
    mode === 'live'
      ? (process.env.RAZORPAY_LIVE_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET)
      : (process.env.RAZORPAY_TEST_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET)
  );

  // Strictly use dedicated RAZORPAY_WEBHOOK_SECRET (never fall back to RAZORPAY_KEY_SECRET)
  const webhookSecret = cleanEnvValue(
    mode === 'live'
      ? (process.env.RAZORPAY_LIVE_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET)
      : (process.env.RAZORPAY_TEST_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET)
  );

  if (mode === 'live' && keyId && !keyId.startsWith('rzp_live_')) {
    throw new Error('RAZORPAY_MODE is live but Key ID is not a live key (rzp_live_...)');
  }
  if (mode === 'test' && keyId && keyId.startsWith('rzp_live_') && process.env.NODE_ENV === 'production') {
    throw new Error('RAZORPAY_MODE is test in production but Key ID is a live key (rzp_live_...); align RAZORPAY_MODE and credentials');
  }

  return { mode, keyId, keySecret, webhookSecret };
}

let _cachedClient = null;
let _cachedClientKey = null;
let _testClientOverride = null;

function setRazorpayClientForTest(mockClient) {
  _testClientOverride = mockClient || null;
}

function withRazorpayTimeout(promise, timeoutMs = 15000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('Payment gateway request timed out. Please try again.');
      err.statusCode = 504;
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function getRazorpayClient() {
  if (_testClientOverride) return _testClientOverride;
  const { keyId, keySecret } = getRazorpayConfig();
  if (!keyId || !keySecret) {
    throw new Error('Razorpay API credentials are not configured');
  }
  const cacheSig = `${keyId}:${keySecret.slice(0, 6)}`;
  if (_cachedClient && _cachedClientKey === cacheSig) {
    return _cachedClient;
  }
  _cachedClient = new Razorpay({ key_id: keyId, key_secret: keySecret });
  _cachedClientKey = cacheSig;
  return _cachedClient;
}

/**
 * Normalize Razorpay SDK errors (which often put details in err.error.description
 * and omit err.message) and map upstream 401 gateway auth failures to 502.
 */
function formatRazorpayError(err) {
  const upstreamStatus = Number(err?.statusCode || 0);
  const desc = err?.error?.description || err?.message || 'Payment gateway request failed';
  if (upstreamStatus === 401 || /authentication failed/i.test(String(desc))) {
    return {
      statusCode: 502,
      message: 'Payment gateway authentication failed. Please check Razorpay Key ID / Key Secret configuration.',
    };
  }
  return {
    statusCode: upstreamStatus >= 400 && upstreamStatus < 600 ? upstreamStatus : 500,
    message: String(desc),
  };
}

function verifyPaymentSignature({ razorpay_order_id, razorpay_payment_id, razorpay_signature }) {
  const { keySecret } = getRazorpayConfig();
  if (!keySecret || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');
  return safeTimingEqual(expected, razorpay_signature);
}

function verifyWebhookSignature(rawBody, signature) {
  const { webhookSecret } = getRazorpayConfig();
  if (!webhookSecret || !signature) return false;
  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody || '')
    .digest('hex');
  return safeTimingEqual(expected, signature);
}

module.exports = {
  cleanEnvValue,
  getRazorpayConfig,
  getRazorpayClient,
  setRazorpayClientForTest,
  withRazorpayTimeout,
  formatRazorpayError,
  verifyPaymentSignature,
  verifyWebhookSignature,
};
