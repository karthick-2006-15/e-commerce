const Razorpay = require('razorpay');
const crypto = require('crypto');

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
  const mode = String(process.env.RAZORPAY_MODE || 'test').trim().toLowerCase() === 'live'
    ? 'live'
    : 'test';

  const keyId = (
    mode === 'live'
      ? (process.env.RAZORPAY_LIVE_KEY_ID || process.env.RAZORPAY_KEY_ID)
      : (process.env.RAZORPAY_TEST_KEY_ID || process.env.RAZORPAY_KEY_ID)
    || ''
  ).trim();

  const keySecret = (
    mode === 'live'
      ? (process.env.RAZORPAY_LIVE_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET)
      : (process.env.RAZORPAY_TEST_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET)
    || ''
  ).trim();

  const webhookSecret = (
    mode === 'live'
      ? (process.env.RAZORPAY_LIVE_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET)
      : (process.env.RAZORPAY_TEST_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET)
    || keySecret
  ).trim();

  if (mode === 'live' && keyId && !keyId.startsWith('rzp_live_')) {
    throw new Error('RAZORPAY_MODE is live but Key ID is not a live key (rzp_live_...)');
  }
  if (mode === 'test' && keyId && keyId.startsWith('rzp_live_') && process.env.NODE_ENV === 'production') {
    throw new Error('RAZORPAY_MODE is test in production but Key ID is a live key (rzp_live_...); align RAZORPAY_MODE and credentials');
  }

  return { mode, keyId, keySecret, webhookSecret };
}

function getRazorpayClient() {
  const { keyId, keySecret } = getRazorpayConfig();
  if (!keyId || !keySecret) {
    throw new Error('Razorpay API credentials are not configured');
  }
  return new Razorpay({ key_id: keyId, key_secret: keySecret });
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
  getRazorpayConfig,
  getRazorpayClient,
  verifyPaymentSignature,
  verifyWebhookSignature,
};
