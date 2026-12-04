const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'test-rzp-secret';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'test-webhook-secret';

const { parseWeightGrams, getPriceByWeight } = require('../utils/pricing');
const { buildShiprocketPayload, mapShiprocketStatusToOrderStatus, parseItemWeightKg } = require('../services/shiprocket');
const { getRazorpayConfig, verifyPaymentSignature, verifyWebhookSignature } = require('../services/razorpay');
const app = require('../server');

let server;
let baseUrl;

function request(method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      url,
      {
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: json, text: data });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Pricing & Weight Unit Tests', () => {
  it('parses valid numeric and string weights', () => {
    assert.equal(parseWeightGrams(undefined), 250);
    assert.equal(parseWeightGrams(250), 250);
    assert.equal(parseWeightGrams(500), 500);
    assert.equal(parseWeightGrams(750), 750);
    assert.equal(parseWeightGrams(1000), 1000);
    assert.equal(parseWeightGrams('250g'), 250);
    assert.equal(parseWeightGrams('1kg'), 1000);
  });

  it('rejects invalid weights', () => {
    assert.throws(() => parseWeightGrams(0), /Invalid weight/);
    assert.throws(() => parseWeightGrams(-250), /Invalid weight/);
    assert.throws(() => parseWeightGrams('300g'), /Invalid weight/);
  });

  it('computes weight-based unit prices accurately', () => {
    assert.equal(getPriceByWeight(400, 250), 100);
    assert.equal(getPriceByWeight(400, 500), 200);
    assert.equal(getPriceByWeight(400, 750), 300);
    assert.equal(getPriceByWeight(400, 1000), 400);
  });
});

describe('API Security, Validation & Static Asset Tests', () => {
  const userToken = jwt.sign({ id: '507f1f77bcf86cd799439011', email: 'user@example.com', role: 'user' }, process.env.JWT_SECRET);
  const adminToken = jwt.sign({ id: '507f1f77bcf86cd799439012', email: 'admin@example.com', role: 'admin' }, process.env.JWT_SECRET);

  before(() => new Promise((resolve) => {
    server = app.listen(0, () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  }));

  after(() => new Promise((resolve) => {
    const mongoose = require('mongoose');
    server.close(() => {
      mongoose.connection.close().catch(() => {}).finally(resolve);
    });
  }));

  it('GET /api/health returns 200 with status ok', async () => {
    const res = await request('GET', '/api/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
    assert.ok(['connected', 'disconnected'].includes(res.body.db));
  });

  it('GET /api/health2 is removed (404)', async () => {
    const res = await request('GET', '/api/health2');
    assert.equal(res.status, 404);
  });

  it('GET /api/config returns 200', async () => {
    const res = await request('GET', '/api/config');
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
  });

  it('GET /robots.txt and /sitemap.xml return 200', async () => {
    const robots = await request('GET', '/robots.txt');
    assert.equal(robots.status, 200);
    assert.match(robots.text, /User-agent:/);

    const sitemap = await request('GET', '/sitemap.xml');
    assert.equal(sitemap.status, 200);
  });

  it('POST /api/users/register validates email and password length', async () => {
    const badEmail = await request('POST', '/api/users/register', { name: 'Test', email: 'not-an-email', password: 'password123' });
    assert.equal(badEmail.status, 400);

    const shortPass = await request('POST', '/api/users/register', { name: 'Test', email: 'test@example.com', password: '123' });
    assert.equal(shortPass.status, 400);
  });

  it('enforces auth & admin RBAC on protected endpoints', async () => {
    const noAuthUsers = await request('GET', '/api/users');
    assert.equal(noAuthUsers.status, 401);

    const userRoleUsers = await request('GET', '/api/users', null, { Authorization: `Bearer ${userToken}` });
    assert.equal(userRoleUsers.status, 403);

    const noAuthOrdersAll = await request('GET', '/api/orders/all');
    assert.equal(noAuthOrdersAll.status, 401);

    const userRoleOrdersAll = await request('GET', '/api/orders/all', null, { Authorization: `Bearer ${userToken}` });
    assert.equal(userRoleOrdersAll.status, 403);

    const noAuthMyOrders = await request('GET', '/api/orders/my-orders');
    assert.equal(noAuthMyOrders.status, 401);

    const noAuthCreateProd = await request('POST', '/api/products', { name: 'Test', price: 100 });
    assert.equal(noAuthCreateProd.status, 401);

    const userCreateProd = await request('POST', '/api/products', { name: 'Test', price: 100 }, { Authorization: `Bearer ${userToken}` });
    assert.equal(userCreateProd.status, 403);

    const noAuthShiprocket = await request('POST', '/api/shiprocket/create-order', { order: { orderId: 'SWM-1' } });
    assert.equal(noAuthShiprocket.status, 401);

    const userShiprocket = await request('POST', '/api/shiprocket/create-order', { order: { orderId: 'SWM-1' } }, { Authorization: `Bearer ${userToken}` });
    assert.equal(userShiprocket.status, 403);
  });

  it('PUT /api/orders/:orderId rejects invalid status for admin', async () => {
    const res = await request('PUT', '/api/orders/SWM-2024-00001', { status: 'hacked_status' }, { Authorization: `Bearer ${adminToken}` });
    assert.equal(res.status, 400);
  });

  it('POST /api/payments/create-order validates items and address', async () => {
    const emptyItems = await request('POST', '/api/payments/create-order', { orderData: { items: [] } });
    assert.equal(emptyItems.status, 400);

    const badAddr = await request('POST', '/api/payments/create-order', {
      orderData: {
        items: [{ id: '507f1f77bcf86cd799439011', qty: 1 }],
        address: { firstName: 'Test', phone: '123', email: 'bad', line1: '', pincode: '12' },
      },
    });
    assert.equal(badAddr.status, 400);
  });

  it('returns 200 when DB is connected or 503 fast-fail when disconnected', async () => {
    const mongoose = require('mongoose');
    const expected = mongoose.connection.readyState === 1 ? 200 : 503;
    const start = Date.now();
    const [cats, prods, coupons] = await Promise.all([
      request('GET', '/api/categories'),
      request('GET', '/api/products'),
      request('GET', '/api/coupons'),
    ]);
    const elapsed = Date.now() - start;
    assert.equal(cats.status, expected);
    assert.equal(prods.status, expected);
    assert.equal(coupons.status, expected);
    assert.ok(elapsed < 2000, `Expected fast response < 2000ms, got ${elapsed}ms`);
  });

  it('POST /api/payments/webhook rejects missing or invalid signature', async () => {
    const noSig = await request('POST', '/api/payments/webhook', { event: 'payment.captured' });
    assert.equal(noSig.status, 400);

    const badSig = await request('POST', '/api/payments/webhook', { event: 'payment.captured' }, { 'x-razorpay-signature': 'deadbeef' });
    assert.equal(badSig.status, 400);
  });

  it('enforces admin RBAC on Shiprocket sync, retry, refresh, and pickup endpoints', async () => {
    const syncNoAuth = await request('POST', '/api/shiprocket/sync/SWM-2024-00001');
    assert.equal(syncNoAuth.status, 401);

    const syncUser = await request('POST', '/api/shiprocket/sync/SWM-2024-00001', null, { Authorization: `Bearer ${userToken}` });
    assert.equal(syncUser.status, 403);

    const retryUser = await request('POST', '/api/shiprocket/retry-failed', null, { Authorization: `Bearer ${userToken}` });
    assert.equal(retryUser.status, 403);

    const refreshUser = await request('POST', '/api/shiprocket/refresh/SWM-2024-00001', null, { Authorization: `Bearer ${userToken}` });
    assert.equal(refreshUser.status, 403);

    const pickupUser = await request('GET', '/api/shiprocket/pickup-locations', null, { Authorization: `Bearer ${userToken}` });
    assert.equal(pickupUser.status, 403);
  });

  it('validates Shiprocket webhook token and payload', async () => {
    process.env.SHIPROCKET_WEBHOOK_TOKEN = 'sr-test-secret';
    const noTok = await request('POST', '/api/shiprocket/webhook', { order_id: 'SWM-1' });
    assert.equal(noTok.status, 401);

    const badTok = await request('POST', '/api/shiprocket/webhook', { order_id: 'SWM-1' }, { 'x-api-key': 'wrong' });
    assert.equal(badTok.status, 401);

    const missingOrder = await request('POST', '/api/shiprocket/webhook', {}, { 'x-api-key': 'sr-test-secret' });
    assert.equal(missingOrder.status, 400);
  });

  it('serves PWA manifest.webmanifest, sw.js, and VAPID public key', async () => {
    const manifest = await request('GET', '/manifest.webmanifest');
    assert.equal(manifest.status, 200);
    assert.equal(manifest.body.display, 'standalone');
    assert.ok(Array.isArray(manifest.body.icons) && manifest.body.icons.length >= 2);

    const sw = await request('GET', '/sw.js');
    assert.equal(sw.status, 200);
    assert.match(sw.text, /showNotification/);

    process.env.VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'test-vapid-pub';
    const vapid = await request('GET', '/api/push/vapid-public-key');
    assert.equal(vapid.status, 200);
    assert.ok(vapid.body.publicKey);
  });

  it('enforces admin RBAC and validation on Web Push endpoints', async () => {
    const noAuthStats = await request('GET', '/api/push/stats');
    assert.equal(noAuthStats.status, 401);

    const userStats = await request('GET', '/api/push/stats', null, { Authorization: `Bearer ${userToken}` });
    assert.equal(userStats.status, 403);

    const userCamp = await request('POST', '/api/push/campaign', { title: 'Hi', body: 'Sale' }, { Authorization: `Bearer ${userToken}` });
    assert.equal(userCamp.status, 403);

    const adminBadCamp = await request('POST', '/api/push/campaign', { title: '', body: '' }, { Authorization: `Bearer ${adminToken}` });
    assert.ok([400, 503].includes(adminBadCamp.status));
  });

  it('blocks XSS/malicious image URLs, enforces Security Monitor RBAC, and blocks NoSQL injection payloads', async () => {
    const xssImg = await request(
      'POST',
      '/api/products',
      { name: 'Test', price: 100, image: 'javascript:alert(1)' },
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(xssImg.status, 400);

    const htmlDataImg = await request(
      'POST',
      '/api/products',
      { name: 'Test', price: 100, image: 'data:text/html;base64,PHNjcmlwdD4=' },
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(htmlDataImg.status, 400);

    const noAuthSec = await request('GET', '/api/security/events');
    assert.equal(noAuthSec.status, 401);

    const userSec = await request('GET', '/api/security/events', null, { Authorization: `Bearer ${userToken}` });
    assert.equal(userSec.status, 403);

    const nosqlLogin = await request('POST', '/api/users/login', {
      email: { $gt: '' },
      password: { $ne: '' },
    });
    assert.ok([400, 401, 500].includes(nosqlLogin.status));
    assert.notEqual(nosqlLogin.status, 200);
  });

  it('prevents IDOR on GET /api/orders/:orderId without auth or matching phone/email', async () => {
    const res = await request('GET', '/api/orders/SWM-2024-00145');
    assert.ok([403, 404, 500].includes(res.status));
    assert.notEqual(res.status, 200);
  });

  it('enforces auth & strong password policy on change-password and admin RBAC on payment reconcile', async () => {
    const noAuthPass = await request('POST', '/api/users/change-password', { currentPassword: 'a', newPassword: 'b' });
    assert.equal(noAuthPass.status, 401);

    const weakPass = await request(
      'POST',
      '/api/users/change-password',
      { currentPassword: 'old', newPassword: 'weak' },
      { Authorization: `Bearer ${userToken}` }
    );
    assert.ok([400, 503].includes(weakPass.status));

    const recNoAuth = await request('POST', '/api/payments/reconcile/SWM-2024-00001');
    assert.equal(recNoAuth.status, 401);

    const recUser = await request('POST', '/api/payments/reconcile/SWM-2024-00001', null, { Authorization: `Bearer ${userToken}` });
    assert.equal(recUser.status, 403);
  });
});

describe('Shiprocket Payload & Status Mapping Tests', () => {
  it('builds valid Prepaid & COD Shiprocket payloads and rejects invalid pincodes', () => {
    const order = {
      orderId: 'SWM-2024-99999',
      createdAt: new Date('2026-12-04T10:00:00Z'),
      subtotal: 400,
      discount: 40,
      payment: { method: 'online' },
      address: { firstName: 'Karthick', lastName: 'S', line1: '12 Main St', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001', phone: '+91 9876543210', email: 'test@example.com' },
      items: [{ id: 'p1', name: 'Spicy Mixture', qty: 2, price: 100, weight: '250g' }],
    };
    const payload = buildShiprocketPayload(order, 'MainBakery');
    assert.equal(payload.order_id, 'SWM-2024-99999');
    assert.equal(payload.pickup_location, 'MainBakery');
    assert.equal(payload.payment_method, 'Prepaid');
    assert.equal(payload.sub_total, 360);
    assert.equal(payload.billing_phone, '9876543210');
    assert.equal(payload.billing_pincode, '600001');
    assert.equal(payload.weight, 0.5);
    assert.equal(parseItemWeightKg('1kg'), 1);

    assert.throws(() => buildShiprocketPayload({ ...order, address: { ...order.address, pincode: 'Swamyb' } }), /Invalid 6-digit pincode/);
  });

  it('maps Shiprocket shipment statuses accurately', () => {
    assert.equal(mapShiprocketStatusToOrderStatus('Delivered'), 'delivered');
    assert.equal(mapShiprocketStatusToOrderStatus('Out for Delivery'), 'out_for_delivery');
    assert.equal(mapShiprocketStatusToOrderStatus('In Transit'), 'out_for_delivery');
    assert.equal(mapShiprocketStatusToOrderStatus('Pickup Scheduled'), 'packed');
    assert.equal(mapShiprocketStatusToOrderStatus('RTO Initiated'), 'cancelled');
  });
});

describe('Razorpay Test/Live Config & Signature Tests', () => {
  it('defaults to test mode and rejects non-live Key ID when RAZORPAY_MODE=live', () => {
    const prevMode = process.env.RAZORPAY_MODE;
    const prevLive = process.env.RAZORPAY_LIVE_KEY_ID;
    process.env.RAZORPAY_MODE = 'test';
    assert.equal(getRazorpayConfig().mode, 'test');

    process.env.RAZORPAY_MODE = 'live';
    process.env.RAZORPAY_LIVE_KEY_ID = 'rzp_test_wrong';
    assert.throws(() => getRazorpayConfig(), /not a live key/);

    process.env.RAZORPAY_LIVE_KEY_ID = 'rzp_live_valid123';
    assert.equal(getRazorpayConfig().mode, 'live');
    assert.equal(getRazorpayConfig().keyId, 'rzp_live_valid123');

    if (prevMode === undefined) delete process.env.RAZORPAY_MODE;
    else process.env.RAZORPAY_MODE = prevMode;
    if (prevLive === undefined) delete process.env.RAZORPAY_LIVE_KEY_ID;
    else process.env.RAZORPAY_LIVE_KEY_ID = prevLive;
  });

  it('verifies payment and webhook HMAC-SHA256 signatures strictly', () => {
    const { keySecret, webhookSecret } = getRazorpayConfig();
    const sig = crypto.createHmac('sha256', keySecret).update('order_123|pay_456').digest('hex');
    assert.equal(verifyPaymentSignature({ razorpay_order_id: 'order_123', razorpay_payment_id: 'pay_456', razorpay_signature: sig }), true);
    assert.equal(verifyPaymentSignature({ razorpay_order_id: 'order_123', razorpay_payment_id: 'pay_456', razorpay_signature: 'tampered' }), false);

    const body = Buffer.from(JSON.stringify({ event: 'payment.captured' }));
    const whSig = crypto.createHmac('sha256', webhookSecret).update(body).digest('hex');
    assert.equal(verifyWebhookSignature(body, whSig), true);
    assert.equal(verifyWebhookSignature(body, 'bad'), false);
  });
});
