const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

process.env.NODE_ENV = 'test';
if (process.env.TEST_MONGO_URI) {
  process.env.MONGO_URI = process.env.TEST_MONGO_URI;
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'test-rzp-secret';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'test-webhook-secret';

const TEST_RUN_STARTED_AT = new Date();

const { parseWeightGrams, getPriceByWeight } = require('../utils/pricing');
const {
  buildShiprocketPayload,
  mapShiprocketStatusToOrderStatus,
  parseItemWeightKg,
  setShiprocketSyncForTest,
  syncOrderToShiprocket,
  getSRToken,
} = require('../services/shiprocket');
const { getRazorpayConfig, verifyPaymentSignature, verifyWebhookSignature } = require('../services/razorpay');
const app = require('../server');

// Default test-mode Shiprocket mock: validates payload and records calls without EVER hitting live Shiprocket API
const globalMockShiprocketCalls = [];
function installDefaultShiprocketMock() {
  setShiprocketSyncForTest(async (order, payload) => {
    globalMockShiprocketCalls.push({ orderId: order.orderId, mode: order.payment?.mode, payload });
    return {
      order_id: `MOCK-SR-ORD-${order.orderId}`,
      shipment_id: `MOCK-SR-SHP-${order.orderId}`,
      awb_code: `MOCKAWB${Date.now().toString().slice(-6)}`,
      courier_name: 'MockCourier',
      status: 'Order Created',
    };
  });
}
installDefaultShiprocketMock();

/**
 * Safely deletes ONLY test-generated telemetry (SecurityEvent & PaymentAuditLog)
 * created on or after `sinceDate` from localhost / isolated test identifiers.
 * Never touches pre-existing or genuine production records.
 */
async function cleanupTestTelemetry(sinceDate = TEST_RUN_STARTED_AT, extraRzpOrderIds = []) {
  const mongoose = require('mongoose');
  if (mongoose.connection.readyState !== 1) return;
  const SecurityEvent = require('../models/SecurityEvent');
  const PaymentAuditLog = require('../models/PaymentAuditLog');

  await SecurityEvent.deleteMany({
    createdAt: { $gte: sinceDate },
    $or: [
      { ip: { $in: ['::ffff:127.0.0.1', '127.0.0.1', '::1'] } },
      { userId: '507f1f77bcf86cd799439011' },
    ],
  }).catch(() => {});

  const auditOr = [
    { paymentId: /^pay_(pf|rec|e2e|wh|srtest)_/i },
    { razorpayOrderId: /^order_(pf|rec|e2e|wh|srtest)_/i },
    { sessionId: /^(PAY-UNPAID|PAY-PAID|PAY-SR|PS-REC|PS-WH|PS-SRTEST)/i },
  ];
  if (extraRzpOrderIds.length) {
    auditOr.push({ razorpayOrderId: { $in: extraRzpOrderIds } });
  }
  await PaymentAuditLog.deleteMany({
    createdAt: { $gte: sinceDate },
    $or: auditOr,
  }).catch(() => {});
}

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

  it('enforces single-selection weight state without duplicate card IDs in frontend/app.js', () => {
    const fs = require('fs');
    const path = require('path');
    const appJs = fs.readFileSync(path.join(__dirname, '../../frontend/app.js'), 'utf8');
    assert.equal(appJs.includes('id="card-${pid}"'), false, 'Duplicate card IDs must not exist');
    assert.ok(appJs.includes('data-product-id="${pid}"'), 'Cards must use data-product-id');
    assert.ok(appJs.includes('aria-pressed'), 'Weight buttons must set aria-pressed');
    assert.ok(appJs.includes('syncProductCardUI'), 'Weight selection must sync all card instances');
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

describe('Checkout, COD Removal & Reconciliation Tests', () => {
  let cServer;
  let cBaseUrl;

  function cReq(method, path, body = null) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, cBaseUrl);
      const payload = body ? JSON.stringify(body) : null;
      const req = http.request(
        url,
        {
          method,
          headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => {
            let json = null;
            try { json = JSON.parse(data); } catch {}
            resolve({ status: res.statusCode, body: json, text: data });
          });
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  before(() => new Promise((resolve) => {
    cServer = app.listen(0, () => {
      cBaseUrl = `http://127.0.0.1:${cServer.address().port}`;
      resolve();
    });
  }));

  after(() => new Promise((resolve) => {
    cServer.close(resolve);
  }));

  it('rejects unsupported COD requests on both /api/payments/create-order and /api/orders', async () => {
    const validAddr = {
      firstName: 'Karthick',
      phone: '9876543210',
      email: 'test@example.com',
      line1: '12 Main Street',
      city: 'Chennai',
      state: 'Tamil Nadu',
      pincode: '600001',
    };

    const codPay = await cReq('POST', '/api/payments/create-order', {
      orderData: { items: [{ id: '507f1f77bcf86cd799439011', qty: 1, weight: 250 }], address: validAddr, paymentMethod: 'cod' },
    });
    assert.equal(codPay.status, 400);
    assert.match(codPay.body.message, /COD|Razorpay/i);

    const codOrder = await cReq('POST', '/api/orders', {
      items: [{ id: '507f1f77bcf86cd799439011', qty: 1, weight: 250 }],
      address: validAddr,
      payment: { method: 'cod' },
    });
    assert.ok([400, 503].includes(codOrder.status));
    if (codOrder.status === 400) {
      assert.match(codOrder.body.message, /COD|Razorpay/i);
    }

    const directOrder = await cReq('POST', '/api/orders', {
      items: [{ id: '507f1f77bcf86cd799439011', qty: 1, weight: 250 }],
      address: validAddr,
      payment: { method: 'online' },
    });
    assert.ok([400, 503].includes(directOrder.status));
  });

  it('validates missing customer info, invalid phone, email, address, and pincode on checkout', async () => {
    const items = [{ id: '507f1f77bcf86cd799439011', qty: 1, weight: 250 }];

    const noName = await cReq('POST', '/api/payments/create-order', {
      orderData: { items, address: { phone: '9876543210', email: 'a@b.com', line1: '1 St', pincode: '600001' } },
    });
    assert.equal(noName.status, 400);

    const badPhone = await cReq('POST', '/api/payments/create-order', {
      orderData: { items, address: { firstName: 'Test', phone: '123', email: 'a@b.com', line1: '1 St', pincode: '600001' } },
    });
    assert.equal(badPhone.status, 400);

    const badEmail = await cReq('POST', '/api/payments/create-order', {
      orderData: { items, address: { firstName: 'Test', phone: '9876543210', email: 'not-email', line1: '1 St', pincode: '600001' } },
    });
    assert.equal(badEmail.status, 400);

    const noLine1 = await cReq('POST', '/api/payments/create-order', {
      orderData: { items, address: { firstName: 'Test', phone: '9876543210', email: 'a@b.com', pincode: '600001' } },
    });
    assert.equal(noLine1.status, 400);

    const badPin = await cReq('POST', '/api/payments/create-order', {
      orderData: { items, address: { firstName: 'Test', phone: '9876543210', email: 'a@b.com', line1: '1 St', pincode: '123' } },
    });
    assert.equal(badPin.status, 400);
  });

  it('validates reconcile-session and coupon validate payloads', async () => {
    const recEmpty = await cReq('POST', '/api/payments/reconcile-session', {});
    assert.ok([400, 503].includes(recEmpty.status));

    const couponEmpty = await cReq('POST', '/api/coupons/validate', { code: '', subtotal: 500 });
    assert.ok([400, 503].includes(couponEmpty.status));
  });

  it('validates location geocoding, Shiprocket serviceability, and saved address auth', async () => {
    const badRev = await cReq('GET', '/api/location/reverse?lat=abc&lng=77');
    assert.equal(badRev.status, 400);

    const shortSearch = await cReq('GET', '/api/location/search?q=ab');
    assert.equal(shortSearch.status, 400);

    const badPinGet = await cReq('GET', '/api/shiprocket/serviceability?pincode=123');
    assert.equal(badPinGet.status, 400);

    const badPinPost = await cReq('POST', '/api/shiprocket/check-delivery', { pincode: 'abc' });
    assert.equal(badPinPost.status, 400);

    const noAuthAddrs = await cReq('GET', '/api/users/addresses');
    assert.equal(noAuthAddrs.status, 401);

    const noAuthPostAddr = await cReq('POST', '/api/users/addresses', { name: 'Test', phone: '9876543210', street: 'Main', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' });
    assert.equal(noAuthPostAddr.status, 401);

    const noAuthDelAddr = await cReq('DELETE', '/api/users/addresses/507f1f77bcf86cd799439011');
    assert.equal(noAuthDelAddr.status, 401);
  });

  it('normalizes transactional/promotional push preferences independently and validates push preference routes', async () => {
    const { normalizeNotificationPrefs } = require('../services/push');

    const defaults = normalizeNotificationPrefs({});
    assert.equal(defaults.orderOptIn, true);
    assert.equal(defaults.promoOptIn, false);
    assert.equal(defaults.preferences.transactional.orderConfirmed, true);
    assert.equal(defaults.preferences.promotional.newOffers, false);

    // Disabling all promotional alerts must NOT disable transactional order updates
    const noPromo = normalizeNotificationPrefs({
      transactional: { orderConfirmed: true, orderShipped: true, outForDelivery: true, orderDelivered: true },
      promotional: { newOffers: false, festivalDiscounts: false, newProducts: false, specialCoupons: false },
    });
    assert.equal(noPromo.orderOptIn, true);
    assert.equal(noPromo.promoOptIn, false);

    // Enabling one promotional preference sets promoOptIn=true
    const withPromo = normalizeNotificationPrefs({
      promotional: { newOffers: true },
    });
    assert.equal(withPromo.promoOptIn, true);
    assert.equal(withPromo.orderOptIn, true);

    const badPref = await cReq('PUT', '/api/push/preferences', {});
    assert.ok([400, 503].includes(badPref.status));

    const badUnsub = await cReq('POST', '/api/push/unsubscribe', {});
    assert.ok([400, 503].includes(badUnsub.status));
  });
});

describe('Account Recovery, OTP Security & Password Change Tests', () => {
  const mongoose = require('mongoose');
  const User = require('../models/User');
  const { setEmailTransportForTest } = require('../services/email');
  let pServer;
  let pBaseUrl;

  function pReq(method, path, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, pBaseUrl);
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
            resolve({ status: res.statusCode, body: json, text: data });
          });
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  before(async () => {
    await new Promise((resolve) => {
      pServer = app.listen(0, () => {
        pBaseUrl = `http://127.0.0.1:${pServer.address().port}`;
        resolve();
      });
    });
    if (mongoose.connection.readyState !== 1 && process.env.MONGO_URI) {
      await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 }).catch(() => {});
    }
  });

  after(async () => {
    setEmailTransportForTest(null);
    await new Promise((resolve) => pServer.close(resolve));
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.close().catch(() => {});
    }
  });

  it('validates forgot-password, verify-reset-otp, and reset-password inputs', async () => {
    const badEmail = await pReq('POST', '/api/users/forgot-password', { email: 'not-an-email' });
    assert.ok([400, 503].includes(badEmail.status));

    const badOtp = await pReq('POST', '/api/users/verify-reset-otp', { email: 'a@b.com', otp: '123' });
    assert.ok([400, 503].includes(badOtp.status));

    const weakReset = await pReq('POST', '/api/users/reset-password', {
      email: 'a@b.com',
      resetToken: 'tok',
      newPassword: 'Password123',
      confirmPassword: 'Password123',
    });
    assert.ok([400, 503].includes(weakReset.status));

    const mismatchReset = await pReq('POST', '/api/users/reset-password', {
      email: 'a@b.com',
      resetToken: 'tok',
      newPassword: 'StrongPass#99',
      confirmPassword: 'DifferentPass#99',
    });
    assert.ok([400, 503].includes(mismatchReset.status));
  });

  it('executes full OTP recovery, email failure handling, reset, change-password, and JWT invalidation', async (t) => {
    if (mongoose.connection.readyState !== 1) {
      t.skip('MongoDB not connected in test environment');
      return;
    }
    const testEmail = `pwtest_${Date.now()}@example.com`;
    const initialPass = 'InitialPass#1';
    const resetPass = 'ResetStrong#2';
    const changedPass = 'ChangedStrong#3';
    const sentEmails = [];

    try {
      // 1. Register test user
      const reg = await pReq('POST', '/api/users/register', {
        name: 'PW Security Test',
        email: testEmail,
        phone: '9876543210',
        password: initialPass,
      });
      assert.equal(reg.status, 201);
      const tokenV0 = reg.body.token;

      // 2. Unregistered email returns generic 200 without sending mail
      setEmailTransportForTest(async (msg) => { sentEmails.push(msg); return { sent: true }; });
      const unreg = await pReq('POST', '/api/users/forgot-password', { email: 'nobody_never_exists@example.com' });
      assert.equal(unreg.status, 200);
      assert.match(unreg.body.message, /If an account exists/i);
      assert.equal(sentEmails.length, 0);

      // 3. Email delivery failure returns 503 and does not claim OTP sent
      setEmailTransportForTest(async () => ({ sent: false, error: 'SMTP down' }));
      const failMail = await pReq('POST', '/api/users/forgot-password', { email: testEmail });
      assert.equal(failMail.status, 503);

      // 4. Valid registered email sends 6-digit OTP (stored hashed, never plain)
      setEmailTransportForTest(async (msg) => { sentEmails.push(msg); return { sent: true }; });
      const reqOtp = await pReq('POST', '/api/users/forgot-password', { email: testEmail });
      assert.equal(reqOtp.status, 200);
      assert.equal(sentEmails.length, 1);
      const otpMatch = sentEmails[0].text.match(/\b(\d{6})\b/);
      assert.ok(otpMatch, '6-digit OTP should be present in email text');
      const validOtp = otpMatch[1];

      const userDoc = await User.findOne({ email: testEmail }).lean();
      assert.ok(userDoc.passwordReset.otpHash);
      assert.notEqual(userDoc.passwordReset.otpHash, validOtp);

      // 5. Resend cooldown enforced (429 within 60s)
      const resendEarly = await pReq('POST', '/api/users/forgot-password', { email: testEmail });
      assert.equal(resendEarly.status, 429);

      // 6. Wrong OTP rejected
      const wrongOtp = await pReq('POST', '/api/users/verify-reset-otp', { email: testEmail, otp: validOtp === '000000' ? '111111' : '000000' });
      assert.equal(wrongOtp.status, 400);

      // 7. Valid OTP verified -> issues single-use resetToken
      const verifyOk = await pReq('POST', '/api/users/verify-reset-otp', { email: testEmail, otp: validOtp });
      assert.equal(verifyOk.status, 200);
      assert.ok(verifyOk.body.resetToken);
      const resetToken = verifyOk.body.resetToken;

      // 8. Reusing the same OTP fails
      const reuseOtp = await pReq('POST', '/api/users/verify-reset-otp', { email: testEmail, otp: validOtp });
      assert.equal(reuseOtp.status, 400);

      // 9. Reset password with valid resetToken succeeds
      const resetOk = await pReq('POST', '/api/users/reset-password', {
        email: testEmail,
        resetToken,
        newPassword: resetPass,
        confirmPassword: resetPass,
      });
      assert.equal(resetOk.status, 200);

      // 10. Reusing resetToken fails
      const reuseTok = await pReq('POST', '/api/users/reset-password', {
        email: testEmail,
        resetToken,
        newPassword: changedPass,
        confirmPassword: changedPass,
      });
      assert.equal(reuseTok.status, 400);

      // 11. Old JWT (tokenV0) is invalidated after reset
      const oldJwtCheck = await pReq('GET', '/api/users/addresses', null, { Authorization: `Bearer ${tokenV0}` });
      assert.equal(oldJwtCheck.status, 401);

      // 12. Login with old password fails, login with new password succeeds
      const oldLogin = await pReq('POST', '/api/users/login', { email: testEmail, password: initialPass });
      assert.equal(oldLogin.status, 401);
      const newLogin = await pReq('POST', '/api/users/login', { email: testEmail, password: resetPass });
      assert.equal(newLogin.status, 200);
      const tokenV1 = newLogin.body.token;

      // 13. Change Password: wrong current -> 401, same password -> 400, valid -> 200 & invalidates tokenV1
      const wrongCur = await pReq('POST', '/api/users/change-password', {
        currentPassword: 'WrongPassword#9',
        newPassword: changedPass,
        confirmPassword: changedPass,
      }, { Authorization: `Bearer ${tokenV1}` });
      assert.equal(wrongCur.status, 401);

      const sameCur = await pReq('POST', '/api/users/change-password', {
        currentPassword: resetPass,
        newPassword: resetPass,
        confirmPassword: resetPass,
      }, { Authorization: `Bearer ${tokenV1}` });
      assert.equal(sameCur.status, 400);

      const changeOk = await pReq('POST', '/api/users/change-password', {
        currentPassword: resetPass,
        newPassword: changedPass,
        confirmPassword: changedPass,
      }, { Authorization: `Bearer ${tokenV1}` });
      assert.equal(changeOk.status, 200);

      const invalidatedV1 = await pReq('GET', '/api/users/addresses', null, { Authorization: `Bearer ${tokenV1}` });
      assert.equal(invalidatedV1.status, 401);

      const finalLogin = await pReq('POST', '/api/users/login', { email: testEmail, password: changedPass });
      assert.equal(finalLogin.status, 200);
    } finally {
      await User.deleteOne({ email: testEmail }).catch(() => {});
      await cleanupTestTelemetry();
    }
  });
});

describe('Payment-First Order Processing & Race Condition Tests', () => {
  const mongoose = require('mongoose');
  const User = require('../models/User');
  const Product = require('../models/Product');
  const Order = require('../models/Order');
  const PaymentSession = require('../models/PaymentSession');
  const { finalizePaidSession } = require('../services/orderFinalizer');
  let pfServer;
  let pfBaseUrl;

  function pfReq(method, path, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, pfBaseUrl);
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
            resolve({ status: res.statusCode, body: json, text: data });
          });
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  function signWebhookPayload(payloadObj) {
    const raw = JSON.stringify(payloadObj);
    const { webhookSecret } = getRazorpayConfig();
    return crypto.createHmac('sha256', webhookSecret).update(raw).digest('hex');
  }

  function signPayment(rzpOrderId, rzpPaymentId) {
    const { keySecret } = getRazorpayConfig();
    return crypto.createHmac('sha256', keySecret).update(`${rzpOrderId}|${rzpPaymentId}`).digest('hex');
  }

  before(async () => {
    await new Promise((resolve) => {
      pfServer = app.listen(0, () => {
        pfBaseUrl = `http://127.0.0.1:${pfServer.address().port}`;
        resolve();
      });
    });
    if (mongoose.connection.readyState !== 1 && process.env.MONGO_URI) {
      await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 }).catch(() => {});
    }
  });

  after(async () => {
    await new Promise((resolve) => pfServer.close(resolve));
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.close().catch(() => {});
    }
  });

  it('enforces admin RBAC on GET /api/payments/sessions', async () => {
    const userTok = jwt.sign({ id: '507f1f77bcf86cd799439011', email: 'u@example.com', role: 'user' }, process.env.JWT_SECRET);
    const noAuth = await pfReq('GET', '/api/payments/sessions');
    assert.equal(noAuth.status, 401);

    const asUser = await pfReq('GET', '/api/payments/sessions', null, { Authorization: `Bearer ${userTok}` });
    assert.equal(asUser.status, 403);
  });

  it('enforces payment-first lifecycle: unpaid/failed/invalid sessions never create Orders, verified payment creates 1 Order, concurrent callbacks are idempotent', async (t) => {
    if (mongoose.connection.readyState !== 1) {
      t.skip('MongoDB not connected in test environment');
      return;
    }

    const ts = Date.now();
    const custEmail = `pf_cust_${ts}@example.com`;
    const adminEmail = `pf_admin_${ts}@example.com`;
    let custUser = null;
    let adminUser = null;
    let testProduct = null;
    const createdSessionIds = [];
    const createdOrderIds = [];

    try {
      // Seed isolated test customer, admin, and product
      custUser = await User.create({
        name: 'PF Customer',
        email: custEmail,
        phone: '9876543210',
        password: 'HashedPassword#1',
        role: 'user',
      });
      adminUser = await User.create({
        name: 'PF Admin',
        email: adminEmail,
        phone: '9876543211',
        password: 'HashedPassword#1',
        role: 'admin',
      });
      testProduct = await Product.create({
        name: `PF Test Murukku ${ts}`,
        price: 400,
        stock: 20,
        active: true,
        category: 'Savouries',
      });

      const custToken = jwt.sign({ id: custUser._id.toString(), email: custEmail, role: 'user', tv: 0 }, process.env.JWT_SECRET);
      const adminToken = jwt.sign({ id: adminUser._id.toString(), email: adminEmail, role: 'admin', tv: 0 }, process.env.JWT_SECRET);

      const baseAddress = {
        firstName: 'PF',
        lastName: 'Customer',
        phone: '9876543210',
        email: custEmail,
        line1: '12 Bakery Lane',
        city: 'Chennai',
        state: 'Tamil Nadu',
        pincode: '600001',
      };

      // 1. Create an unpaid PaymentSession (simulating Pay Now before payment completion)
      const rzpOrderUnpaid = `order_pf_unpaid_${ts}`;
      const unpaidSession = await PaymentSession.create({
        sessionId: `PAY-UNPAID-${ts}`,
        idempotencyKey: `idem_unpaid_${ts}`,
        razorpayOrderId: rzpOrderUnpaid,
        userId: custUser._id,
        items: [{ id: testProduct._id.toString(), name: testProduct.name, price: 200, weight: '500g', weightGrams: 500, qty: 2 }],
        address: baseAddress,
        subtotal: 400,
        discount: 0,
        deliveryCharge: 0,
        total: 400,
        status: 'created',
      });
      createdSessionIds.push(unpaidSession.sessionId);

      // Verify unpaid session does NOT exist in Order collection, Admin /orders/all, or Customer /orders/my-orders
      assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpOrderUnpaid }), 0);

      const adminOrdersBefore = await pfReq('GET', '/api/orders/all', null, { Authorization: `Bearer ${adminToken}` });
      assert.equal(adminOrdersBefore.status, 200);
      assert.equal(adminOrdersBefore.body.orders.some(o => o.payment?.razorpay_order_id === rzpOrderUnpaid), false);

      const custOrdersBefore = await pfReq('GET', '/api/orders/my-orders', null, { Authorization: `Bearer ${custToken}` });
      assert.equal(custOrdersBefore.status, 200);
      assert.equal(custOrdersBefore.body.orders.length, 0);

      // Admin CAN inspect payment sessions separately via /api/payments/sessions
      const adminSessions = await pfReq('GET', '/api/payments/sessions', null, { Authorization: `Bearer ${adminToken}` });
      assert.equal(adminSessions.status, 200);
      assert.ok(adminSessions.body.sessions.some(s => s.sessionId === unpaidSession.sessionId));

      // 2. Payment failed webhook marks PaymentSession failed, creates 0 Orders, does NOT deduct stock
      const failPayload = {
        event: 'payment.failed',
        payload: {
          payment: {
            entity: {
              id: `pay_pf_fail_${ts}`,
              order_id: rzpOrderUnpaid,
              error_description: 'Insufficient funds',
            },
          },
        },
      };
      const failWh = await pfReq('POST', '/api/payments/webhook', failPayload, {
        'x-razorpay-signature': signWebhookPayload(failPayload),
      });
      assert.equal(failWh.status, 200);
      const updatedUnpaid = await PaymentSession.findOne({ sessionId: unpaidSession.sessionId }).lean();
      assert.equal(updatedUnpaid.status, 'failed');
      assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpOrderUnpaid }), 0);
      assert.equal((await Product.findById(testProduct._id).lean()).stock, 20);

      // 3. Invalid HMAC signature, amount mismatch, and non-INR currency are rejected and create 0 Orders
      const rzpOrderPaid = `order_pf_paid_${ts}`;
      const rzpPayId = `pay_pf_paid_${ts}`;
      const paidSession = await PaymentSession.create({
        sessionId: `PAY-PAID-${ts}`,
        idempotencyKey: `idem_paid_${ts}`,
        razorpayOrderId: rzpOrderPaid,
        userId: custUser._id,
        items: [{ id: testProduct._id.toString(), name: testProduct.name, price: 200, weight: '500g', weightGrams: 500, qty: 2 }],
        address: baseAddress,
        subtotal: 400,
        discount: 0,
        deliveryCharge: 0,
        total: 400,
        status: 'created',
      });
      createdSessionIds.push(paidSession.sessionId);

      const badSigRes = await pfReq('POST', '/api/orders', {
        sessionId: paidSession.sessionId,
        payment: { method: 'online', razorpay_order_id: rzpOrderPaid, razorpay_payment_id: rzpPayId, razorpay_signature: 'invalid_sig' },
      }, { Authorization: `Bearer ${custToken}` });
      assert.equal(badSigRes.status, 400);
      assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpOrderPaid }), 0);

      // Amount mismatch in webhook (300 INR instead of 400 INR)
      const wrongAmtPayload = {
        event: 'payment.captured',
        payload: { payment: { entity: { id: rzpPayId, order_id: rzpOrderPaid, amount: 30000, currency: 'INR' } } },
      };
      const wrongAmtWh = await pfReq('POST', '/api/payments/webhook', wrongAmtPayload, {
        'x-razorpay-signature': signWebhookPayload(wrongAmtPayload),
      });
      assert.equal(wrongAmtWh.status, 400);
      assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpOrderPaid }), 0);

      // Currency mismatch in webhook (USD instead of INR)
      const wrongCurPayload = {
        event: 'payment.captured',
        payload: { payment: { entity: { id: rzpPayId, order_id: rzpOrderPaid, amount: 40000, currency: 'USD' } } },
      };
      const wrongCurWh = await pfReq('POST', '/api/payments/webhook', wrongCurPayload, {
        'x-razorpay-signature': signWebhookPayload(wrongCurPayload),
      });
      assert.equal(wrongCurWh.status, 400);
      assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpOrderPaid }), 0);

      // 4. Concurrent frontend verification + duplicate payment.captured webhooks -> EXACTLY 1 Order & stock deducted ONCE
      const validSig = signPayment(rzpOrderPaid, rzpPayId);
      const validWhPayload = {
        event: 'payment.captured',
        payload: { payment: { entity: { id: rzpPayId, order_id: rzpOrderPaid, amount: 40000, currency: 'INR' } } },
      };
      const validWhSig = signWebhookPayload(validWhPayload);

      const [r1, r2, r3, r4] = await Promise.all([
        pfReq('POST', '/api/orders', {
          sessionId: paidSession.sessionId,
          payment: { method: 'online', razorpay_order_id: rzpOrderPaid, razorpay_payment_id: rzpPayId, razorpay_signature: validSig },
        }, { Authorization: `Bearer ${custToken}` }),
        pfReq('POST', '/api/orders', {
          sessionId: paidSession.sessionId,
          payment: { method: 'online', razorpay_order_id: rzpOrderPaid, razorpay_payment_id: rzpPayId, razorpay_signature: validSig },
        }, { Authorization: `Bearer ${custToken}` }),
        pfReq('POST', '/api/payments/webhook', validWhPayload, { 'x-razorpay-signature': validWhSig }),
        pfReq('POST', '/api/payments/webhook', validWhPayload, { 'x-razorpay-signature': validWhSig }),
      ]);

      assert.ok([200, 201].includes(r1.status), `Expected 200/201, got ${r1.status}`);
      assert.ok([200, 201].includes(r2.status), `Expected 200/201, got ${r2.status}`);
      assert.equal(r3.status, 200);
      assert.equal(r4.status, 200);

      const matchingOrders = await Order.find({ 'payment.razorpay_order_id': rzpOrderPaid }).lean();
      assert.equal(matchingOrders.length, 1, 'Must create exactly ONE confirmed Order');
      const confirmedOrder = matchingOrders[0];
      createdOrderIds.push(confirmedOrder.orderId);

      assert.equal(confirmedOrder.status, 'confirmed');
      assert.equal(confirmedOrder.payment.status, 'paid');
      assert.equal(confirmedOrder.payment.razorpay_payment_id, rzpPayId);
      assert.equal(confirmedOrder.stockDeducted, true);

      // Stock deducted ONCE (20 - 2 = 18)
      assert.equal((await Product.findById(testProduct._id).lean()).stock, 18);

      // PaymentSession marked paid and linked to orderId
      const finalizedSession = await PaymentSession.findOne({ sessionId: paidSession.sessionId }).lean();
      assert.equal(finalizedSession.status, 'paid');
      assert.equal(finalizedSession.orderId, confirmedOrder.orderId);

      // Confirmed order now visible in Admin /orders/all and Customer /orders/my-orders
      const adminOrdersAfter = await pfReq('GET', '/api/orders/all', null, { Authorization: `Bearer ${adminToken}` });
      assert.equal(adminOrdersAfter.status, 200);
      assert.ok(adminOrdersAfter.body.orders.some(o => o.orderId === confirmedOrder.orderId));

      const custOrdersAfter = await pfReq('GET', '/api/orders/my-orders', null, { Authorization: `Bearer ${custToken}` });
      assert.equal(custOrdersAfter.status, 200);
      assert.equal(custOrdersAfter.body.orders.length, 1);
      assert.equal(custOrdersAfter.body.orders[0].orderId, confirmedOrder.orderId);

      // 5. Shiprocket sync failure resilience: confirmed order stays saved even if Shiprocket fails/skips
      const rzpOrderSr = `order_pf_sr_${ts}`;
      const rzpPaySr = `pay_pf_sr_${ts}`;
      const srSession = await PaymentSession.create({
        sessionId: `PAY-SR-${ts}`,
        idempotencyKey: `idem_sr_${ts}`,
        razorpayOrderId: rzpOrderSr,
        userId: custUser._id,
        items: [{ id: testProduct._id.toString(), name: testProduct.name, price: 200, weight: '500g', weightGrams: 500, qty: 1 }],
        address: { ...baseAddress, pincode: '000000' }, // forces Shiprocket validation failure
        subtotal: 200,
        discount: 0,
        deliveryCharge: 0,
        total: 200,
        status: 'created',
      });
      createdSessionIds.push(srSession.sessionId);

      const srResult = await finalizePaidSession({
        razorpayOrderId: rzpOrderSr,
        razorpayPaymentId: rzpPaySr,
        verifiedAmountPaise: 20000,
        verifiedCurrency: 'INR',
      });
      assert.ok(srResult.order && srResult.order.orderId);
      createdOrderIds.push(srResult.order.orderId);
      assert.equal(srResult.order.status, 'confirmed');
      assert.equal(srResult.order.payment.status, 'paid');
    } finally {
      if (createdOrderIds.length) await Order.deleteMany({ orderId: { $in: createdOrderIds } }).catch(() => {});
      if (createdSessionIds.length) await PaymentSession.deleteMany({ sessionId: { $in: createdSessionIds } }).catch(() => {});
      await cleanupTestTelemetry(TEST_RUN_STARTED_AT);
      if (testProduct) await Product.deleteOne({ _id: testProduct._id }).catch(() => {});
      if (custUser) await User.deleteOne({ _id: custUser._id }).catch(() => {});
      if (adminUser) await User.deleteOne({ _id: adminUser._id }).catch(() => {});
    }
  });
});



describe('Automated Payment Reconciliation System Tests', () => {
  const mongoose = require('mongoose');
  const User = require('../models/User');
  const Product = require('../models/Product');
  const Order = require('../models/Order');
  const PaymentSession = require('../models/PaymentSession');
  const PaymentAuditLog = require('../models/PaymentAuditLog');
  const {
    setRazorpayClientForTest,
    runReconciliationSweep,
    reconcileSingleSession,
  } = require('../services/reconciliation');

  let rServer;
  let rBaseUrl;

  function rReq(method, path, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, rBaseUrl);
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
            resolve({ status: res.statusCode, body: json, text: data });
          });
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  function signWh(payloadObj) {
    const { webhookSecret } = getRazorpayConfig();
    return crypto.createHmac('sha256', webhookSecret).update(JSON.stringify(payloadObj)).digest('hex');
  }

  before(async () => {
    await new Promise((resolve) => {
      rServer = app.listen(0, () => {
        rBaseUrl = `http://127.0.0.1:${rServer.address().port}`;
        resolve();
      });
    });
    if (mongoose.connection.readyState !== 1 && process.env.MONGO_URI) {
      await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 }).catch(() => {});
    }
  });

  after(async () => {
    setRazorpayClientForTest(null);
    await new Promise((resolve) => rServer.close(resolve));
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.close().catch(() => {});
    }
  });

  it('enforces admin RBAC on all Payment Reconciliation Monitor endpoints', async () => {
    const userTok = jwt.sign({ id: '507f1f77bcf86cd799439011', email: 'u@example.com', role: 'user' }, process.env.JWT_SECRET);

    const endpoints = [
      ['GET', '/api/payments/reconciliation/summary'],
      ['GET', '/api/payments/reconciliation/logs'],
      ['POST', '/api/payments/reconciliation/run-sweep'],
      ['GET', '/api/payments/reconciliation/PS-123'],
      ['POST', '/api/payments/reconciliation/PS-123/verify'],
      ['POST', '/api/payments/reconciliation/PS-123/reconcile'],
    ];
    for (const [m, p] of endpoints) {
      const noAuth = await rReq(m, p);
      assert.equal(noAuth.status, 401, `${m} ${p} should require auth`);
      const asUser = await rReq(m, p, null, { Authorization: `Bearer ${userTok}` });
      assert.equal(asUser.status, 403, `${m} ${p} should require admin`);
    }
  });

  it('recovers browser-disconnected/expired/legacy payments, flags orphans & mismatches, handles API outages, and prevents duplicates under concurrent workers', async (t) => {
    if (mongoose.connection.readyState !== 1) {
      t.skip('MongoDB not connected in test environment');
      return;
    }

    const ts = Date.now();
    const adminEmail = `rec_admin_${ts}@example.com`;
    const custEmail = `rec_cust_${ts}@example.com`;
    let adminUser = null;
    let custUser = null;
    let testProduct = null;
    const createdSessionIds = [];
    const createdRzpOrderIds = [];
    const createdOrderIds = [];

    try {
      adminUser = await User.create({ name: 'Rec Admin', email: adminEmail, phone: '9876543219', password: 'HashedPassword#1', role: 'admin' });
      custUser = await User.create({ name: 'Rec Cust', email: custEmail, phone: '9876543218', password: 'HashedPassword#1', role: 'user' });
      testProduct = await Product.create({ name: `Rec Test Laddu ${ts}`, price: 400, stock: 50, active: true, category: 'Sweets' });

      const adminToken = jwt.sign({ id: adminUser._id.toString(), email: adminEmail, role: 'admin', tv: 0 }, process.env.JWT_SECRET);
      const baseAddress = {
        firstName: 'Rec',
        lastName: 'Customer',
        phone: '9876543218',
        email: custEmail,
        line1: '99 Bakery Road',
        city: 'Chennai',
        state: 'Tamil Nadu',
        pincode: '600001',
      };
      const baseItems = [{ id: testProduct._id.toString(), name: testProduct.name, price: 200, weight: '500g', weightGrams: 500, qty: 2 }];

      // Mock Razorpay Test Mode responses keyed by razorpayOrderId
      const mockPaymentsByOrder = {};
      setRazorpayClientForTest({
        orders: {
          fetchPayments: async (rzpOrderId) => {
            const entry = mockPaymentsByOrder[rzpOrderId];
            if (entry instanceof Error) throw entry;
            return { items: entry || [] };
          },
        },
      });

      // 1. Browser disconnected (captured on Razorpay, no frontend callback) + simultaneous workers + Render restart expired lock
      const rzpDisc = `order_rec_disc_${ts}`;
      const payDisc = `pay_rec_disc_${ts}`;
      createdRzpOrderIds.push(rzpDisc);
      const sDisc = await PaymentSession.create({
        sessionId: `PS-DISC-${ts}`,
        idempotencyKey: `idem_disc_${ts}`,
        razorpayOrderId: rzpDisc,
        userId: custUser._id,
        items: baseItems,
        address: baseAddress,
        subtotal: 400,
        deliveryCharge: 0,
        total: 400,
        status: 'created',
        // Simulate stale lock left behind by a crashed Render process (expired 1 min ago)
        lockUntil: new Date(Date.now() - 60000),
        lockOwner: 'crashed-render-instance',
      });
      createdSessionIds.push(sDisc.sessionId);
      mockPaymentsByOrder[rzpDisc] = [{ id: payDisc, status: 'captured', amount: 40000, currency: 'INR', created_at: Math.floor(Date.now() / 1000) - 30 }];

      // Fire 2 simultaneous background workers + 2 simultaneous manual admin reconcile calls
      await Promise.all([
        runReconciliationSweep({ workerId: 'worker-A', ignoreSchedule: true }),
        runReconciliationSweep({ workerId: 'worker-B', ignoreSchedule: true }),
        rReq('POST', `/api/payments/reconciliation/${sDisc.sessionId}/reconcile`, null, { Authorization: `Bearer ${adminToken}` }),
        rReq('POST', `/api/payments/reconciliation/${sDisc.sessionId}/reconcile`, null, { Authorization: `Bearer ${adminToken}` }),
      ]);

      const discOrders = await Order.find({ 'payment.razorpay_order_id': rzpDisc }).lean();
      assert.equal(discOrders.length, 1, 'Simultaneous workers + manual clicks must create EXACTLY 1 Order');
      createdOrderIds.push(discOrders[0].orderId);
      assert.equal(discOrders[0].status, 'confirmed');
      assert.equal(discOrders[0].payment.status, 'paid');
      assert.equal(discOrders[0].recoveredPayment, true);
      assert.ok(discOrders[0].reconciledAt);
      // Stock deducted ONCE: 50 - 2 = 48
      assert.equal((await Product.findById(testProduct._id).lean()).stock, 48);

      // 2. Payment captured AFTER checkout session expired -> still safely recovers!
      const rzpExp = `order_rec_exp_${ts}`;
      const payExp = `pay_rec_exp_${ts}`;
      createdRzpOrderIds.push(rzpExp);
      const sExp = await PaymentSession.create({
        sessionId: `PS-EXP-${ts}`,
        razorpayOrderId: rzpExp,
        userId: custUser._id,
        items: baseItems,
        address: baseAddress,
        subtotal: 400,
        deliveryCharge: 0,
        total: 400,
        status: 'expired',
      });
      createdSessionIds.push(sExp.sessionId);
      mockPaymentsByOrder[rzpExp] = [{ id: payExp, status: 'captured', amount: 40000, currency: 'INR', created_at: Math.floor(Date.now() / 1000) }];
      const expRes = await reconcileSingleSession(sExp.sessionId, { trigger: 'automatic' });
      assert.equal(expRes.reconciled, true);
      assert.ok(expRes.order?.orderId);
      createdOrderIds.push(expRes.order.orderId);
      // Stock deducted ONCE more: 48 - 2 = 46
      assert.equal((await Product.findById(testProduct._id).lean()).stock, 46);

      // 3. Authorized-not-captured payment -> MUST NOT confirm order!
      const rzpAuth = `order_rec_auth_${ts}`;
      createdRzpOrderIds.push(rzpAuth);
      const sAuth = await PaymentSession.create({
        sessionId: `PS-AUTH-${ts}`,
        razorpayOrderId: rzpAuth,
        userId: custUser._id,
        items: baseItems,
        address: baseAddress,
        subtotal: 400,
        deliveryCharge: 0,
        total: 400,
        status: 'created',
      });
      createdSessionIds.push(sAuth.sessionId);
      mockPaymentsByOrder[rzpAuth] = [{ id: `pay_auth_${ts}`, status: 'authorized', amount: 40000, currency: 'INR', created_at: Math.floor(Date.now() / 1000) }];

      // Even if admin clicks Reconcile, backend independently verifies and refuses to confirm uncaptured payment
      const authAdminRes = await rReq('POST', `/api/payments/reconciliation/${sAuth.sessionId}/reconcile`, null, { Authorization: `Bearer ${adminToken}` });
      assert.equal(authAdminRes.status, 200);
      assert.equal(authAdminRes.body.reconciled, false);
      assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpAuth }), 0);
      const sAuthAfter = await PaymentSession.findOne({ sessionId: sAuth.sessionId }).lean();
      assert.equal(sAuthAfter.razorpayStatus, 'authorized');
      assert.ok(sAuthAfter.nextRetryAt);

      // 4. Amount mismatch on Razorpay -> flagged for manual investigation, 0 Orders created
      const rzpMismatch = `order_rec_mis_${ts}`;
      createdRzpOrderIds.push(rzpMismatch);
      const sMis = await PaymentSession.create({
        sessionId: `PS-MIS-${ts}`,
        razorpayOrderId: rzpMismatch,
        userId: custUser._id,
        items: baseItems,
        address: baseAddress,
        subtotal: 400,
        deliveryCharge: 0,
        total: 400,
        status: 'created',
      });
      createdSessionIds.push(sMis.sessionId);
      mockPaymentsByOrder[rzpMismatch] = [{ id: `pay_mis_${ts}`, status: 'captured', amount: 25000, currency: 'INR', created_at: Math.floor(Date.now() / 1000) }];
      const misRes = await reconcileSingleSession(sMis.sessionId, { trigger: 'automatic' });
      assert.equal(misRes.flaggedForInvestigation, true);
      assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpMismatch }), 0);

      // 5. Missing internal payment session (orphan captured webhook) -> flagged for manual investigation, never lost
      const rzpOrphan = `order_rec_orphan_${ts}`;
      const payOrphan = `pay_rec_orphan_${ts}`;
      createdRzpOrderIds.push(rzpOrphan);
      const orphanPayload = {
        event: 'payment.captured',
        payload: { payment: { entity: { id: payOrphan, order_id: rzpOrphan, amount: 35000, currency: 'INR', email: custEmail, contact: '9876543218' } } },
      };
      const orphanWh = await rReq('POST', '/api/payments/webhook', orphanPayload, { 'x-razorpay-signature': signWh(orphanPayload) });
      assert.equal(orphanWh.status, 200);
      const orphanSession = await PaymentSession.findOne({ razorpayOrderId: rzpOrphan }).lean();
      assert.ok(orphanSession, 'Orphan captured payment must be recorded for manual investigation');
      createdSessionIds.push(orphanSession.sessionId);
      assert.equal(orphanSession.isOrphanPayment, true);
      assert.equal(orphanSession.reconciliationStatus, 'manual_investigation');
      assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpOrphan }), 0);

      // 6. Legacy pending Order -> updated in-place instead of creating a duplicate
      const rzpLegacy = `order_rec_legacy_${ts}`;
      const payLegacy = `pay_rec_legacy_${ts}`;
      createdRzpOrderIds.push(rzpLegacy);
      const legacyOrdId = `SWM-LEGACY-${ts}`;
      createdOrderIds.push(legacyOrdId);
      await Order.create({
        orderId: legacyOrdId,
        userId: custUser._id,
        items: baseItems,
        address: baseAddress,
        payment: { method: 'online', status: 'pending', razorpay_order_id: rzpLegacy },
        subtotal: 400,
        deliveryCharge: 0,
        total: 400,
        status: 'pending',
        stockDeducted: false,
      });
      mockPaymentsByOrder[rzpLegacy] = [{ id: payLegacy, status: 'captured', amount: 40000, currency: 'INR', created_at: Math.floor(Date.now() / 1000) }];
      await runReconciliationSweep({ workerId: 'worker-legacy', ignoreSchedule: true });
      const legacyOrders = await Order.find({ 'payment.razorpay_order_id': rzpLegacy }).lean();
      assert.equal(legacyOrders.length, 1, 'Legacy pending order must be updated in-place, never duplicated');
      assert.equal(legacyOrders[0].orderId, legacyOrdId);
      assert.equal(legacyOrders[0].status, 'confirmed');
      assert.equal(legacyOrders[0].payment.status, 'paid');
      assert.equal(legacyOrders[0].recoveredPayment, true);
      // Stock deducted ONCE: 46 - 2 = 44
      assert.equal((await Product.findById(testProduct._id).lean()).stock, 44);

      // 7. Razorpay API temporarily unavailable -> records error, increments retryCount, schedules backoff, releases lock
      const rzpDown = `order_rec_down_${ts}`;
      createdRzpOrderIds.push(rzpDown);
      const sDown = await PaymentSession.create({
        sessionId: `PS-DOWN-${ts}`,
        razorpayOrderId: rzpDown,
        userId: custUser._id,
        items: baseItems,
        address: baseAddress,
        subtotal: 400,
        deliveryCharge: 0,
        total: 400,
        status: 'created',
      });
      createdSessionIds.push(sDown.sessionId);
      mockPaymentsByOrder[rzpDown] = new Error('ETIMEDOUT Razorpay API unreachable');
      await assert.rejects(() => reconcileSingleSession(sDown.sessionId, { trigger: 'automatic' }), /ETIMEDOUT/);
      const sDownAfter = await PaymentSession.findOne({ sessionId: sDown.sessionId }).lean();
      assert.equal(sDownAfter.retryCount, 1);
      assert.ok(sDownAfter.nextRetryAt);
      assert.equal(sDownAfter.lockUntil, null, 'Lock must be released on transient API failure');

      // 8. Admin Reconciliation Monitor summary & audit logs API verification
      const summaryRes = await rReq('GET', '/api/payments/reconciliation/summary?filter=all', null, { Authorization: `Bearer ${adminToken}` });
      assert.equal(summaryRes.status, 200);
      assert.ok(summaryRes.body.summary.totalTransactions >= 5);
      assert.ok(summaryRes.body.summary.reconciledPayments >= 2);
      assert.ok(summaryRes.body.summary.manualInvestigation >= 2);

      const detailRes = await rReq('GET', `/api/payments/reconciliation/${sDisc.sessionId}`, null, { Authorization: `Bearer ${adminToken}` });
      assert.equal(detailRes.status, 200);
      assert.ok(Array.isArray(detailRes.body.logs) && detailRes.body.logs.length >= 1);
    } finally {
      setRazorpayClientForTest(null);
      if (createdOrderIds.length) await Order.deleteMany({ orderId: { $in: createdOrderIds } }).catch(() => {});
      if (createdSessionIds.length) await PaymentSession.deleteMany({ sessionId: { $in: createdSessionIds } }).catch(() => {});
      if (createdRzpOrderIds.length) await PaymentAuditLog.deleteMany({ razorpayOrderId: { $in: createdRzpOrderIds } }).catch(() => {});
      await cleanupTestTelemetry(TEST_RUN_STARTED_AT, createdRzpOrderIds);
      if (testProduct) await Product.deleteOne({ _id: testProduct._id }).catch(() => {});
      if (custUser) await User.deleteOne({ _id: custUser._id }).catch(() => {});
      if (adminUser) await User.deleteOne({ _id: adminUser._id }).catch(() => {});
    }
  });
});



describe('Production Remediation, Caching, Pagination, Compression & Security Tests', () => {
  const mongoose = require('mongoose');
  const fs = require('fs');
  const path = require('path');
  const Order = require('../models/Order');
  const Product = require('../models/Product');
  const User = require('../models/User');
  const StoreSettings = require('../models/StoreSettings');
  const { invalidateCache } = require('../utils/cache');
  const { sanitizeOrderItemImage, persistImageIfBase64 } = require('../utils/imageStorage');

  let sServer;
  let sBaseUrl;

  function sReq(method, p, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(p, sBaseUrl);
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
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            let text = buf.toString('utf8');
            let json = null;
            try { json = JSON.parse(text); } catch {}
            resolve({ status: res.statusCode, headers: res.headers, body: json, text, bytes: buf.length });
          });
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  before(async () => {
    await new Promise((resolve) => {
      sServer = app.listen(0, () => {
        sBaseUrl = `http://127.0.0.1:${sServer.address().port}`;
        resolve();
      });
    });
    if (mongoose.connection.readyState !== 1 && process.env.MONGO_URI) {
      await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 }).catch(() => {});
    }
  });

  after(async () => {
    await new Promise((resolve) => sServer.close(resolve));
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.close().catch(() => {});
    }
  });

  it('enforces Content-Security-Policy and gzip HTTP compression', async () => {
    const res = await sReq('GET', '/index.html', null, { 'Accept-Encoding': 'gzip' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], 'gzip', 'Compressible HTML must be gzip-encoded');
    assert.ok(res.headers['content-security-policy'], 'CSP header must be enabled');
    assert.match(res.headers['content-security-policy'], /checkout\.razorpay\.com/);
    assert.match(res.headers['content-security-policy'], /object-src 'none'/);
  });

  it('rejects RAZORPAY_MODE=test with rzp_live_ key when NODE_ENV=production', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevMode = process.env.RAZORPAY_MODE;
    const prevTestKey = process.env.RAZORPAY_TEST_KEY_ID;
    try {
      process.env.NODE_ENV = 'production';
      process.env.RAZORPAY_MODE = 'test';
      process.env.RAZORPAY_TEST_KEY_ID = 'rzp_live_mismatch123';
      assert.throws(() => getRazorpayConfig(), /align RAZORPAY_MODE/);
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
      if (prevMode === undefined) delete process.env.RAZORPAY_MODE; else process.env.RAZORPAY_MODE = prevMode;
      if (prevTestKey === undefined) delete process.env.RAZORPAY_TEST_KEY_ID; else process.env.RAZORPAY_TEST_KEY_ID = prevTestKey;
    }
  });

  it('strips base64 images from order items and persists uploaded base64 product images to static assets', () => {
    assert.equal(sanitizeOrderItemImage('data:image/png;base64,iVBORw0KGgo='), '');
    assert.equal(sanitizeOrderItemImage('/assets/products/test.webp'), '/assets/products/test.webp');

    // 1x1 transparent PNG
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const url = persistImageIfBase64(tinyPng, 'unit-test-pixel');
    assert.match(url, /^\/assets\/products\/unit-test-pixel-[a-f0-9]+\.png$/);
    const diskPath = path.join(__dirname, '../../frontend', url.replace(/^\//, ''));
    assert.ok(fs.existsSync(diskPath));
    fs.unlinkSync(diskPath);
  });

  it('verifies product/order/user pagination, catalog cache hit & invalidation, settings persistence, and Order IXSCAN index usage', async (t) => {
    if (mongoose.connection.readyState !== 1) {
      t.skip('MongoDB not connected in test environment');
      return;
    }

    const adminTok = jwt.sign({ id: '507f1f77bcf86cd799439012', email: 'admin@example.com', role: 'admin' }, process.env.JWT_SECRET);
    const userTok = jwt.sign({ id: '507f1f77bcf86cd799439011', email: 'user@example.com', role: 'user' }, process.env.JWT_SECRET);

    // Ensure indexes are built on Order & Product
    await Promise.all([Order.syncIndexes(), Product.syncIndexes()]);

    // 1. Product pagination + cache MISS -> HIT -> invalidate -> MISS
    invalidateCache('products');
    const p1 = await sReq('GET', '/api/products?page=1&limit=2');
    assert.equal(p1.status, 200);
    assert.equal(p1.headers['x-cache'], 'MISS');
    assert.ok(p1.body.pagination && p1.body.pagination.limit === 2 && p1.body.pagination.page === 1);
    assert.ok(p1.body.products.length <= 2);

    const p2 = await sReq('GET', '/api/products?page=1&limit=2');
    assert.equal(p2.status, 200);
    assert.equal(p2.headers['x-cache'], 'HIT');

    invalidateCache('products');
    const p3 = await sReq('GET', '/api/products?page=1&limit=2');
    assert.equal(p3.headers['x-cache'], 'MISS');

    // 2. Orders & Users pagination
    const ordPage = await sReq('GET', '/api/orders/all?page=1&limit=5', null, { Authorization: `Bearer ${adminTok}` });
    assert.equal(ordPage.status, 200);
    assert.ok(ordPage.body.pagination && ordPage.body.pagination.limit === 5);
    assert.ok(ordPage.body.orders.length <= 5);

    const usrPage = await sReq('GET', '/api/users?page=1&limit=5', null, { Authorization: `Bearer ${adminTok}` });
    assert.equal(usrPage.status, 200);
    assert.ok(usrPage.body.pagination && usrPage.body.pagination.limit === 5);

    // 3. StoreSettings RBAC & MongoDB persistence
    const noAuthSet = await sReq('PUT', '/api/settings', { storeName: 'Hacked' });
    assert.equal(noAuthSet.status, 401);
    const userSet = await sReq('PUT', '/api/settings', { storeName: 'Hacked' }, { Authorization: `Bearer ${userTok}` });
    assert.equal(userSet.status, 403);

    const prevSettings = await StoreSettings.findOne({ key: 'default' }).lean();
    try {
      const saveRes = await sReq('PUT', '/api/settings', { storeName: 'Swamy Bakery', freeDeliveryAbove: 499, deliveryCharge: 49 }, { Authorization: `Bearer ${adminTok}` });
      assert.equal(saveRes.status, 200);
      assert.equal(saveRes.body.settings.storeName, 'Swamy Bakery');

      const getRes = await sReq('GET', '/api/settings');
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body.settings.storeName, 'Swamy Bakery');
    } finally {
      if (!prevSettings) {
        await StoreSettings.deleteOne({ key: 'default' }).catch(() => {});
      }
      await cleanupTestTelemetry();
    }

    // 4. Verify MongoDB explain() uses IXSCAN on Order { userId, createdAt }
    const explain = await Order.find({ userId: new mongoose.Types.ObjectId('507f1f77bcf86cd799439011'), status: { $ne: 'pending' } })
      .sort({ createdAt: -1 })
      .explain('executionStats');
    const planStr = JSON.stringify(explain.queryPlanner || explain);
    assert.ok(planStr.includes('IXSCAN'), 'Order query by userId + createdAt must use IXSCAN');
  });
});

describe('End-to-End Customer Journey, Web Push Delivery & Technical SEO Tests', () => {
  const mongoose = require('mongoose');
  const User = require('../models/User');
  const Product = require('../models/Product');
  const Coupon = require('../models/Coupon');
  const Order = require('../models/Order');
  const PaymentSession = require('../models/PaymentSession');
  const PushSubscription = require('../models/PushSubscription');
  const { setWebPushSenderForTest } = require('../services/push');

  let eServer;
  let eBaseUrl;

  function eReq(method, p, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(p, eBaseUrl);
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
          res.on('data', (c) => { data += c; });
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

  function signRzpPayment(rzpOrderId, rzpPaymentId) {
    const { keySecret } = getRazorpayConfig();
    return crypto.createHmac('sha256', keySecret).update(`${rzpOrderId}|${rzpPaymentId}`).digest('hex');
  }

  before(async () => {
    process.env.VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'test-vapid-pub-key';
    process.env.VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || 'test-vapid-priv-key';
    await new Promise((resolve) => {
      eServer = app.listen(0, () => {
        eBaseUrl = `http://127.0.0.1:${eServer.address().port}`;
        resolve();
      });
    });
    if (mongoose.connection.readyState !== 1 && process.env.MONGO_URI) {
      await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 }).catch(() => {});
    }
  });

  after(async () => {
    setWebPushSenderForTest(null);
    await new Promise((resolve) => eServer.close(resolve));
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.close().catch(() => {});
    }
  });

  it('validates technical & local SEO: robots.txt, sitemap.xml, meta tags, and accurate JSON-LD schema without fake ratings', async () => {
    const robots = await eReq('GET', '/robots.txt');
    assert.equal(robots.status, 200);
    assert.match(robots.text, /Disallow:\s*\/admin/);
    assert.match(robots.text, /Disallow:\s*\/api\//);
    assert.match(robots.text, /Sitemap:\s*https:\/\/swamybakery\.in\/sitemap\.xml/);

    const sitemap = await eReq('GET', '/sitemap.xml');
    assert.equal(sitemap.status, 200);
    assert.match(sitemap.text, /https:\/\/swamybakery\.in\/shop/);
    assert.match(sitemap.text, /https:\/\/swamybakery\.in\/about/);
    assert.match(sitemap.text, /https:\/\/swamybakery\.in\/contact/);
    assert.equal(sitemap.text.includes('/admin'), false, 'Sitemap must exclude /admin');
    assert.equal(sitemap.text.includes('/checkout'), false, 'Sitemap must exclude /checkout');
    assert.equal(sitemap.text.includes('/cart'), false, 'Sitemap must exclude /cart');

    const home = await eReq('GET', '/index.html');
    assert.equal(home.status, 200);
    assert.match(home.text, /<link rel="icon"/);
    assert.match(home.text, /<meta name="robots" content="index, follow"/);
    assert.match(home.text, /<link rel="canonical"/);
    assert.match(home.text, /property="og:title"/);
    assert.match(home.text, /name="twitter:card"/);
    assert.match(home.text, /Neyyoor/);
    assert.match(home.text, /Monday Market/);
    assert.match(home.text, /Kanyakumari/);
    assert.equal(home.text.includes('aggregateRating'), false, 'Schema must not contain fabricated aggregateRating');

    // Parse embedded JSON-LD strictly
    const ldMatch = home.text.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(ldMatch, 'JSON-LD script tag must exist');
    const parsedLd = JSON.parse(ldMatch[1]);
    assert.ok(Array.isArray(parsedLd['@graph']) && parsedLd['@graph'].length >= 2);
  });

  it('executes complete 18-step customer journey + Web Push delivery, deduplication, promo targeting & 410 expired cleanup', async (t) => {
    if (mongoose.connection.readyState !== 1) {
      t.skip('MongoDB not connected in test environment');
      return;
    }

    const ts = Date.now();
    const custEmail = `e2e_cust_${ts}@example.com`;
    const adminEmail = `e2e_admin_${ts}@example.com`;
    const couponCode = `E2E${String(ts).slice(-5)}`;
    const ep1 = `https://push.test.local/device1-${ts}`;
    const ep2 = `https://push.test.local/device2-${ts}`;
    const epExpired = `https://push.test.local/expired-${ts}`;

    let custUser = null;
    let adminUser = null;
    let testProduct = null;
    let testCoupon = null;
    let createdSessionId = null;
    let createdOrderId = null;

    const deliveredPushes = [];

    try {
      custUser = await User.create({ name: 'E2E Customer', email: custEmail, phone: '9876543210', password: 'HashedPassword#1', role: 'user' });
      adminUser = await User.create({ name: 'E2E Admin', email: adminEmail, phone: '9876543211', password: 'HashedPassword#1', role: 'admin' });
      testProduct = await Product.create({ name: `E2E Banana Chips ${ts}`, price: 400, pricePerKg: 400, stock: 15, active: true, category: 'Snacks', image: '/assets/products/banana-chips-52bcb40e38.jpg' });
      testCoupon = await Coupon.create({ code: couponCode, discount: 10, type: 'percent', min: 100, maxUses: 10, uses: 0, active: true });

      const custToken = jwt.sign({ id: custUser._id.toString(), email: custEmail, role: 'user', tv: 0 }, process.env.JWT_SECRET);
      const adminToken = jwt.sign({ id: adminUser._id.toString(), email: adminEmail, role: 'admin', tv: 0 }, process.env.JWT_SECRET);

      // Intercept Web Push delivery and simulate 410 Gone for epExpired
      setWebPushSenderForTest(async (sub, payload) => {
        if (sub.endpoint === epExpired) {
          const err = new Error('Subscription expired');
          err.statusCode = 410;
          throw err;
        }
        deliveredPushes.push({ endpoint: sub.endpoint, payload });
      });

      // 1. Subscribe 2 active devices (1 with promoOptIn=true, 1 with promoOptIn=false) + 1 expired device
      const sub1 = await eReq('POST', '/api/push/subscribe', {
        subscription: { endpoint: ep1, keys: { p256dh: 'key1', auth: 'auth1' } },
        preferences: {
          transactional: { orderConfirmed: true, orderShipped: true, outForDelivery: true, orderDelivered: true },
          promotional: { newOffers: true, festivalDiscounts: false, newProducts: false, specialCoupons: false },
        },
      }, { Authorization: `Bearer ${custToken}` });
      assert.equal(sub1.status, 201);

      // Re-subscribing same endpoint must NOT create duplicate subscription
      const sub1Dup = await eReq('POST', '/api/push/subscribe', {
        subscription: { endpoint: ep1, keys: { p256dh: 'key1', auth: 'auth1' } },
        preferences: {
          transactional: { orderConfirmed: true, orderShipped: true, outForDelivery: true, orderDelivered: true },
          promotional: { newOffers: true, festivalDiscounts: false, newProducts: false, specialCoupons: false },
        },
      }, { Authorization: `Bearer ${custToken}` });
      assert.equal(sub1Dup.status, 201);
      assert.equal(await PushSubscription.countDocuments({ endpoint: ep1 }), 1);

      // Second device (transactional only, promo disabled)
      const sub2 = await eReq('POST', '/api/push/subscribe', {
        subscription: { endpoint: ep2, keys: { p256dh: 'key2', auth: 'auth2' } },
        orderOptIn: true,
        promoOptIn: false,
      }, { Authorization: `Bearer ${custToken}` });
      assert.equal(sub2.status, 201);

      // Expired device
      await PushSubscription.create({
        endpoint: epExpired,
        keys: { p256dh: 'key3', auth: 'auth3' },
        userId: custUser._id,
        orderOptIn: true,
        promoOptIn: false,
      });

      // 2. Browse products & product detail
      const listRes = await eReq('GET', '/api/products?limit=20');
      assert.equal(listRes.status, 200);
      const detRes = await eReq('GET', `/api/products/${testProduct._id}`);
      assert.equal(detRes.status, 200);
      assert.equal(detRes.body.product.name, testProduct.name);

      // 3. Validate coupon
      const cpRes = await eReq('POST', '/api/coupons/validate', { code: couponCode, subtotal: 200 });
      assert.equal(cpRes.status, 200);
      assert.equal(cpRes.body.discount, 20);

      // 4. Create temporary PaymentSession (unpaid -> must NOT trigger any push notification)
      const rzpOrderId = `order_e2e_${ts}`;
      const rzpPayId = `pay_e2e_${ts}`;
      createdSessionId = `PS-E2E-${ts}`;
      await PaymentSession.create({
        sessionId: createdSessionId,
        idempotencyKey: `idem_e2e_${ts}`,
        razorpayOrderId: rzpOrderId,
        userId: custUser._id,
        items: [{ id: testProduct._id.toString(), name: testProduct.name, price: 200, weight: '500g', qty: 1, image: testProduct.image }],
        address: { firstName: 'E2E', lastName: 'Customer', phone: '9876543210', email: custEmail, line1: '10 Neyyoor Road', city: 'Kanyakumari', state: 'Tamil Nadu', pincode: '629802' },
        subtotal: 200,
        discount: 20,
        couponCode,
        deliveryCharge: 49,
        total: 229,
        status: 'created',
      });
      assert.equal(deliveredPushes.length, 0, 'Unpaid session must NOT send notifications');

      // 5. Verify Razorpay signature & confirm order via POST /api/orders
      const sig = signRzpPayment(rzpOrderId, rzpPayId);
      const confirmRes = await eReq('POST', '/api/orders', {
        sessionId: createdSessionId,
        payment: { method: 'online', razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPayId, razorpay_signature: sig },
      }, { Authorization: `Bearer ${custToken}` });
      assert.equal(confirmRes.status, 200);
      createdOrderId = confirmRes.body.order.orderId;

      // Allow async push promise to settle
      for (let i = 0; i < 20 && deliveredPushes.filter(p => p.payload.title === 'Order Confirmed').length < 2; i++) {
        await new Promise(r => setTimeout(r, 100));
      }

      // Verify stock deducted ONCE (15 -> 14) & coupon used ONCE
      assert.equal((await Product.findById(testProduct._id).lean()).stock, 14);
      assert.equal((await Coupon.findOne({ code: couponCode }).lean()).uses, 1);

      // Verify order appears in My Orders, Admin Orders, and Order Tracking
      const myOrders = await eReq('GET', '/api/orders/my-orders', null, { Authorization: `Bearer ${custToken}` });
      assert.ok(myOrders.body.orders.some(o => o.orderId === createdOrderId));
      const adminOrders = await eReq('GET', '/api/orders/all', null, { Authorization: `Bearer ${adminToken}` });
      assert.ok(adminOrders.body.orders.some(o => o.orderId === createdOrderId));
      const trackRes = await eReq('GET', `/api/orders/${createdOrderId}`, null, { Authorization: `Bearer ${custToken}` });
      assert.equal(trackRes.status, 200);
      assert.equal(trackRes.body.order.status, 'confirmed');

      // Verify Order Confirmed push delivered to BOTH active devices & expired 410 device auto-cleaned!
      const confirmedPushes = deliveredPushes.filter(p => p.payload.title === 'Order Confirmed');
      assert.equal(confirmedPushes.length, 2, 'Order Confirmed must reach both active user devices');
      assert.equal(confirmedPushes[0].payload.url, '/#myorders');
      assert.equal(await PushSubscription.countDocuments({ endpoint: epExpired }), 0, '410 Gone subscription must be auto-deleted');

      // 6. Admin updates status -> out_for_delivery -> delivered; verify notifications delivered ONCE each
      const upd1 = await eReq('PUT', `/api/orders/${createdOrderId}`, { status: 'out_for_delivery' }, { Authorization: `Bearer ${adminToken}` });
      assert.equal(upd1.status, 200);
      for (let i = 0; i < 20 && deliveredPushes.filter(p => p.payload.title === 'Out for Delivery').length < 2; i++) {
        await new Promise(r => setTimeout(r, 100));
      }
      assert.equal(deliveredPushes.filter(p => p.payload.title === 'Out for Delivery').length, 2);

      // Repeating same status update must NOT send duplicate push
      await eReq('PUT', `/api/orders/${createdOrderId}`, { status: 'out_for_delivery' }, { Authorization: `Bearer ${adminToken}` });
      await new Promise(r => setTimeout(r, 100));
      assert.equal(deliveredPushes.filter(p => p.payload.title === 'Out for Delivery').length, 2, 'Duplicate status push must be deduplicated');

      const upd2 = await eReq('PUT', `/api/orders/${createdOrderId}`, { status: 'delivered' }, { Authorization: `Bearer ${adminToken}` });
      assert.equal(upd2.status, 200);
      for (let i = 0; i < 20 && deliveredPushes.filter(p => p.payload.title === 'Order Delivered').length < 2; i++) {
        await new Promise(r => setTimeout(r, 100));
      }
      assert.equal(deliveredPushes.filter(p => p.payload.title === 'Order Delivered').length, 2);

      // 7. Promotional campaign targets ONLY opted-in ep1 (NOT ep2)
      const promoRes = await eReq('POST', '/api/push/campaign', {
        title: 'Test Festive Offer',
        body: 'Fresh chips ready!',
        url: '/#shop',
        category: 'newOffers',
      }, { Authorization: `Bearer ${adminToken}` });
      assert.equal(promoRes.status, 200);
      const promoPushes = deliveredPushes.filter(p => p.payload.title === 'Test Festive Offer');
      assert.ok(promoPushes.some(p => p.endpoint === ep1), 'Opted-in device must receive promo');
      assert.equal(promoPushes.some(p => p.endpoint === ep2), false, 'Non-promo device must NOT receive promo');

      // 8. Unsubscribe removes subscription from MongoDB
      const unsub = await eReq('POST', '/api/push/unsubscribe', { endpoint: ep1 });
      assert.equal(unsub.status, 200);
      assert.equal(await PushSubscription.countDocuments({ endpoint: ep1 }), 0);
    } finally {
      setWebPushSenderForTest(null);
      if (createdOrderId) await Order.deleteOne({ orderId: createdOrderId }).catch(() => {});
      if (createdSessionId) await PaymentSession.deleteOne({ sessionId: createdSessionId }).catch(() => {});
      await PushSubscription.deleteMany({ endpoint: { $in: [ep1, ep2, epExpired] } }).catch(() => {});
      await cleanupTestTelemetry();
      if (testCoupon) await Coupon.deleteOne({ _id: testCoupon._id }).catch(() => {});
      if (testProduct) await Product.deleteOne({ _id: testProduct._id }).catch(() => {});
      if (custUser) await User.deleteOne({ _id: custUser._id }).catch(() => {});
      if (adminUser) await User.deleteOne({ _id: adminUser._id }).catch(() => {});
    }
  });
});

describe('Swamy Bakery Admin Mobile PWA, Push Alerts & Dashboard API Tests', () => {
  const mongoose = require('mongoose');
  const User = require('../models/User');
  const Product = require('../models/Product');
  const Order = require('../models/Order');
  const PaymentSession = require('../models/PaymentSession');
  const AdminPushSubscription = require('../models/AdminPushSubscription');
  const { setAdminPushSenderForTest } = require('../services/adminPush');

  let aServer;
  let aBaseUrl;

  function aReq(method, p, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(p, aBaseUrl);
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
          res.on('data', (c) => { data += c; });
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

  function signRzp(rzpOrderId, rzpPayId) {
    const { keySecret } = getRazorpayConfig();
    return crypto.createHmac('sha256', keySecret).update(`${rzpOrderId}|${rzpPayId}`).digest('hex');
  }

  before(async () => {
    await new Promise((resolve) => {
      aServer = app.listen(0, () => {
        aBaseUrl = `http://127.0.0.1:${aServer.address().port}`;
        resolve();
      });
    });
    if (mongoose.connection.readyState !== 1 && process.env.MONGO_URI) {
      await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 }).catch(() => {});
    }
  });

  after(async () => {
    setAdminPushSenderForTest(null);
    await new Promise((resolve) => aServer.close(resolve));
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.close().catch(() => {});
    }
  });

  it('serves isolated Admin PWA manifest, service worker (/admin/ scope), and no-store admin HTML', async () => {
    const manifest = await aReq('GET', '/admin/manifest.webmanifest');
    assert.equal(manifest.status, 200);
    assert.equal(manifest.body.start_url, '/admin/');
    assert.equal(manifest.body.scope, '/admin/');
    assert.equal(manifest.body.display, 'standalone');
    assert.ok(manifest.body.icons.some(i => i.src === '/assets/admin-icon-192.png'));

    const sw = await aReq('GET', '/admin/sw.js');
    assert.equal(sw.status, 200);
    assert.equal(sw.headers['service-worker-allowed'], '/admin/');
    assert.match(sw.headers['cache-control'], /no-cache/);
    assert.match(sw.text, /url\.pathname\.startsWith\('\/api\/'\)/);
    assert.match(sw.text, /showNotification/);

    const html = await aReq('GET', '/admin/');
    assert.equal(html.status, 200);
    assert.match(html.headers['cache-control'], /no-store/);
    assert.match(html.text, /\/admin\/manifest\.webmanifest/);
    assert.match(html.text, /id="adminBottomNav"/);
  });

  it('enforces admin RBAC and Cache-Control: no-store on all /api/admin/* endpoints', async () => {
    const userTok = jwt.sign({ id: '507f1f77bcf86cd799439011', email: 'u@example.com', role: 'user' }, process.env.JWT_SECRET);
    const routes = [
      ['GET', '/api/admin/dashboard-stats'],
      ['GET', '/api/admin/push/preferences'],
      ['POST', '/api/admin/push/subscribe'],
      ['PUT', '/api/admin/push/preferences'],
      ['POST', '/api/admin/push/unsubscribe'],
      ['POST', '/api/admin/push/test'],
    ];
    for (const [m, p] of routes) {
      const noAuth = await aReq(m, p);
      assert.equal(noAuth.status, 401, `${m} ${p} must require auth`);
      assert.match(noAuth.headers['cache-control'] || '', /no-store/);
      const asUser = await aReq(m, p, {}, { Authorization: `Bearer ${userTok}` });
      assert.equal(asUser.status, 403, `${m} ${p} must require admin role`);
    }
  });

  it('verifies live dashboard stats, multi-device admin push, new-order + low-stock + cancellation alerts, deduplication & 410 cleanup', async (t) => {
    if (mongoose.connection.readyState !== 1) {
      t.skip('MongoDB not connected in test environment');
      return;
    }

    const ts = Date.now();
    const adminEmail = `apwa_admin_${ts}@example.com`;
    const custEmail = `apwa_cust_${ts}@example.com`;
    const ep1 = `https://push.admin.test/dev1-${ts}`;
    const ep2 = `https://push.admin.test/dev2-${ts}`;
    const epGone = `https://push.admin.test/gone-${ts}`;

    let adminUser = null;
    let custUser = null;
    let testProd = null;
    let createdSessionId = null;
    let createdOrderId = null;
    const adminAlerts = [];

    try {
      adminUser = await User.create({ name: 'PWA Admin', email: adminEmail, phone: '9876543211', password: 'HashedPassword#1', role: 'admin' });
      custUser = await User.create({ name: 'PWA Cust', email: custEmail, phone: '9876543210', password: 'HashedPassword#1', role: 'user' });
      // Stock 5 -> after 1 unit ordered, stock becomes 4 (<=5) -> triggers lowStock alert!
      testProd = await Product.create({ name: `Admin Alert Murukku ${ts}`, price: 400, pricePerKg: 400, stock: 5, active: true, category: 'Snacks' });

      const adminToken = jwt.sign({ id: adminUser._id.toString(), email: adminEmail, role: 'admin', tv: 0 }, process.env.JWT_SECRET);
      const custToken = jwt.sign({ id: custUser._id.toString(), email: custEmail, role: 'user', tv: 0 }, process.env.JWT_SECRET);

      setAdminPushSenderForTest(async (sub, payload) => {
        if (sub.endpoint === epGone) {
          const e = new Error('Gone');
          e.statusCode = 410;
          throw e;
        }
        adminAlerts.push({ endpoint: sub.endpoint, payload });
      });

      // 1. Subscribe 2 active admin devices + 1 expired device
      const s1 = await aReq('POST', '/api/admin/push/subscribe', {
        subscription: { endpoint: ep1, keys: { p256dh: 'k1', auth: 'a1' } },
        deviceLabel: 'Owner Phone',
      }, { Authorization: `Bearer ${adminToken}` });
      assert.equal(s1.status, 201);

      const s2 = await aReq('POST', '/api/admin/push/subscribe', {
        subscription: { endpoint: ep2, keys: { p256dh: 'k2', auth: 'a2' } },
        deviceLabel: 'Kitchen Tablet',
      }, { Authorization: `Bearer ${adminToken}` });
      assert.equal(s2.status, 201);

      await AdminPushSubscription.create({
        endpoint: epGone,
        keys: { p256dh: 'k3', auth: 'a3' },
        adminId: adminUser._id,
      });

      // 2. Test notification dispatches to both active devices and auto-deletes 410 device
      const testPush = await aReq('POST', '/api/admin/push/test', {}, { Authorization: `Bearer ${adminToken}` });
      assert.equal(testPush.status, 200);
      assert.equal(testPush.body.sent, 2);
      assert.equal(await AdminPushSubscription.countDocuments({ endpoint: epGone }), 0, '410 admin sub must be cleaned up');

      // 3. Unpaid PaymentSession sends 0 new-order admin alerts
      const rzpOrderId = `order_apwa_${ts}`;
      const rzpPayId = `pay_apwa_${ts}`;
      createdSessionId = `PS-APWA-${ts}`;
      await PaymentSession.create({
        sessionId: createdSessionId,
        idempotencyKey: `idem_apwa_${ts}`,
        razorpayOrderId: rzpOrderId,
        userId: custUser._id,
        items: [{ id: testProd._id.toString(), name: testProd.name, price: 200, weight: '500g', qty: 1 }],
        address: { firstName: 'PWA', lastName: 'Cust', phone: '9876543210', email: custEmail, line1: '5 Neyyoor Rd', city: 'Kanyakumari', state: 'Tamil Nadu', pincode: '629802' },
        subtotal: 200,
        deliveryCharge: 49,
        total: 249,
        status: 'created',
      });
      assert.equal(adminAlerts.filter(a => a.payload.title.includes('New Paid Order')).length, 0);

      // 4. Verify Razorpay payment -> creates confirmed order -> triggers New Paid Order + Low Stock admin alerts
      const confirm = await aReq('POST', '/api/orders', {
        sessionId: createdSessionId,
        payment: { method: 'online', razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPayId, razorpay_signature: signRzp(rzpOrderId, rzpPayId) },
      }, { Authorization: `Bearer ${custToken}` });
      assert.equal(confirm.status, 200);
      createdOrderId = confirm.body.order.orderId;
      for (let i = 0; i < 20 && adminAlerts.filter(a => a.payload.title.includes(`New Paid Order #${createdOrderId}`)).length < 2; i++) {
        await new Promise(r => setTimeout(r, 100));
      }

      assert.equal(adminAlerts.filter(a => a.payload.title.includes(`New Paid Order #${createdOrderId}`)).length, 2);
      assert.equal(adminAlerts.filter(a => a.payload.title === 'Low Stock Alert').length, 2);

      // 5. Live Dashboard Stats reflect new paid order & low-stock product with Cache-Control: no-store
      const dash = await aReq('GET', '/api/admin/dashboard-stats', null, { Authorization: `Bearer ${adminToken}` });
      assert.equal(dash.status, 200);
      assert.match(dash.headers['cache-control'] || '', /no-store/);
      assert.ok(dash.body.stats.todayPaidOrders >= 1);
      assert.ok(dash.body.stats.todayRevenue >= 249);
      assert.ok(dash.body.stats.lowStockProducts.some(p => p.name === testProd.name));
      assert.ok(dash.body.stats.recentOrders.some(o => o.orderId === createdOrderId));

      // 6. Order cancellation triggers deduplicated Order Cancelled admin alert
      const cancelRes = await aReq('PUT', `/api/orders/${createdOrderId}`, { status: 'cancelled' }, { Authorization: `Bearer ${adminToken}` });
      assert.equal(cancelRes.status, 200);
      for (let i = 0; i < 20 && adminAlerts.filter(a => a.payload.title.includes(`Order Cancelled #${createdOrderId}`)).length < 2; i++) {
        await new Promise(r => setTimeout(r, 100));
      }
      assert.equal(adminAlerts.filter(a => a.payload.title.includes(`Order Cancelled #${createdOrderId}`)).length, 2);

      // 7. Unsubscribe removes admin device cleanly
      const unsub = await aReq('POST', '/api/admin/push/unsubscribe', { endpoint: ep1 }, { Authorization: `Bearer ${adminToken}` });
      assert.equal(unsub.status, 200);
      assert.equal(await AdminPushSubscription.countDocuments({ endpoint: ep1 }), 0);

      // 8. Safe config-health diagnostic endpoint (RBAC + no secret leakage)
      const cfgNoAuth = await aReq('GET', '/api/admin/config-health');
      assert.equal(cfgNoAuth.status, 401);
      const cfgOk = await aReq('GET', '/api/admin/config-health', null, { Authorization: `Bearer ${adminToken}` });
      assert.equal(cfgOk.status, 200);
      assert.equal(typeof cfgOk.body.razorpay.modeKeyAligned, 'boolean');
      assert.equal(typeof cfgOk.body.vapid.configured, 'boolean');
      assert.equal(cfgOk.text.includes(process.env.RAZORPAY_KEY_SECRET || 'NEVER'), false, 'Config health must NEVER leak secrets');

      // 9. formatRazorpayError maps upstream Razorpay 401 SDK object to 502 with clear message
      const { formatRazorpayError, cleanEnvValue } = require('../services/razorpay');
      const mapped = formatRazorpayError({ statusCode: 401, error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } });
      assert.equal(mapped.statusCode, 502);
      assert.match(mapped.message, /Payment gateway authentication failed/i);
      assert.equal(cleanEnvValue(' "rzp_test_123" '), 'rzp_test_123');
    } finally {
      setAdminPushSenderForTest(null);
      if (createdOrderId) await Order.deleteOne({ orderId: createdOrderId }).catch(() => {});
      if (createdSessionId) await PaymentSession.deleteOne({ sessionId: createdSessionId }).catch(() => {});
      await AdminPushSubscription.deleteMany({ endpoint: { $in: [ep1, ep2, epGone] } }).catch(() => {});
      await cleanupTestTelemetry();
      if (testProd) await Product.deleteOne({ _id: testProd._id }).catch(() => {});
      if (custUser) await User.deleteOne({ _id: custUser._id }).catch(() => {});
      if (adminUser) await User.deleteOne({ _id: adminUser._id }).catch(() => {});
    }
  });
});

describe('Razorpay Webhook Migration, Strict Secret & Event Idempotency Tests', () => {
  const mongoose = require('mongoose');
  const Product = require('../models/Product');
  const Order = require('../models/Order');
  const PaymentSession = require('../models/PaymentSession');
  const PaymentAuditLog = require('../models/PaymentAuditLog');

  let wServer;
  let wBaseUrl;

  function wReq(method, p, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(p, wBaseUrl);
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
          res.on('data', (c) => { data += c; });
          res.on('end', () => {
            let json = null;
            try { json = JSON.parse(data); } catch {}
            resolve({ status: res.statusCode, body: json, text: data });
          });
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  function signWith(secret, payloadObj) {
    return crypto.createHmac('sha256', secret).update(JSON.stringify(payloadObj)).digest('hex');
  }

  before(async () => {
    await new Promise((resolve) => {
      wServer = app.listen(0, () => {
        wBaseUrl = `http://127.0.0.1:${wServer.address().port}`;
        resolve();
      });
    });
    if (mongoose.connection.readyState !== 1 && process.env.MONGO_URI) {
      await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 }).catch(() => {});
    }
  });

  after(async () => {
    await new Promise((resolve) => wServer.close(resolve));
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.close().catch(() => {});
    }
  });

  it('strictly uses RAZORPAY_WEBHOOK_SECRET and never falls back to RAZORPAY_KEY_SECRET', async () => {
    const { keySecret, webhookSecret } = getRazorpayConfig();
    assert.ok(webhookSecret, 'RAZORPAY_WEBHOOK_SECRET must be set');
    assert.notEqual(webhookSecret, keySecret, 'Webhook secret must be distinct from key secret');

    const payload = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_x', order_id: 'order_x' } } } };
    const signedWithKeySecret = signWith(keySecret, payload);
    const badRes = await wReq('POST', '/api/payments/webhook', payload, { 'x-razorpay-signature': signedWithKeySecret });
    assert.equal(badRes.status, 400, 'Payload signed with RAZORPAY_KEY_SECRET must be rejected');
  });

  it('handles payment.failed -> payment.captured recovery, order.paid, and concurrent payment.captured + order.paid idempotently', async (t) => {
    if (mongoose.connection.readyState !== 1) {
      t.skip('MongoDB not connected in test environment');
      return;
    }

    const ts = Date.now();
    const { webhookSecret } = getRazorpayConfig();
    let testProd = null;
    const sessionIds = [];
    const rzpOrderIds = [];
    const orderIds = [];

    try {
      testProd = await Product.create({ name: `Webhook Murukku ${ts}`, price: 400, pricePerKg: 400, stock: 20, active: true, category: 'Snacks' });
      const baseAddr = {
        firstName: 'WH', lastName: 'Test', phone: '9876543210', email: `wh_${ts}@example.com`,
        line1: '10 Neyyoor Rd', city: 'Kanyakumari', state: 'Tamil Nadu', pincode: '629802',
      };
      const baseItems = [{ id: testProd._id.toString(), name: testProd.name, price: 200, weight: '500g', qty: 1 }];

      // 1. payment.failed followed by later valid payment.captured on the SAME session
      const rzpOrd1 = `order_wh_retry_${ts}`;
      const rzpPay1 = `pay_wh_retry_${ts}`;
      rzpOrderIds.push(rzpOrd1);
      sessionIds.push(`PS-WH1-${ts}`);
      await PaymentSession.create({
        sessionId: `PS-WH1-${ts}`,
        razorpayOrderId: rzpOrd1,
        items: baseItems,
        address: baseAddr,
        subtotal: 200,
        deliveryCharge: 49,
        total: 249,
        status: 'created',
      });

      const failEv = { event: 'payment.failed', payload: { payment: { entity: { id: `pay_fail_${ts}`, order_id: rzpOrd1, error_description: 'Bank timeout' } } } };
      const failRes = await wReq('POST', '/api/payments/webhook', failEv, { 'x-razorpay-signature': signWith(webhookSecret, failEv) });
      assert.equal(failRes.status, 200);
      assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpOrd1 }), 0);
      assert.equal((await Product.findById(testProd._id).lean()).stock, 20);

      // Later valid capture succeeds on the same session!
      const capEv = { event: 'payment.captured', payload: { payment: { entity: { id: rzpPay1, order_id: rzpOrd1, amount: 24900, currency: 'INR', status: 'captured' } } } };
      const capRes = await wReq('POST', '/api/payments/webhook', capEv, { 'x-razorpay-signature': signWith(webhookSecret, capEv) });
      assert.equal(capRes.status, 200);
      const ord1 = await Order.find({ 'payment.razorpay_order_id': rzpOrd1 }).lean();
      assert.equal(ord1.length, 1);
      orderIds.push(ord1[0].orderId);
      assert.equal(ord1[0].status, 'confirmed');
      assert.equal((await Product.findById(testProd._id).lean()).stock, 19);

      // 2. Concurrent payment.captured + order.paid + duplicate order.paid -> EXACTLY 1 Order & stock deducted ONCE
      const rzpOrd2 = `order_wh_paid_${ts}`;
      const rzpPay2 = `pay_wh_paid_${ts}`;
      rzpOrderIds.push(rzpOrd2);
      sessionIds.push(`PS-WH2-${ts}`);
      await PaymentSession.create({
        sessionId: `PS-WH2-${ts}`,
        razorpayOrderId: rzpOrd2,
        items: baseItems,
        address: baseAddr,
        subtotal: 200,
        deliveryCharge: 49,
        total: 249,
        status: 'created',
      });

      // Uncaptured order.paid must NOT confirm order
      const uncapOrderPaid = {
        event: 'order.paid',
        payload: {
          order: { entity: { id: rzpOrd2, amount_paid: 24900, currency: 'INR', status: 'paid' } },
          payment: { entity: { id: rzpPay2, order_id: rzpOrd2, amount: 24900, currency: 'INR', status: 'authorized' } },
        },
      };
      const uncapRes = await wReq('POST', '/api/payments/webhook', uncapOrderPaid, { 'x-razorpay-signature': signWith(webhookSecret, uncapOrderPaid) });
      assert.equal(uncapRes.status, 200);
      assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpOrd2 }), 0);

      // Valid concurrent order.paid + payment.captured
      const validOrderPaid = {
        event: 'order.paid',
        payload: {
          order: { entity: { id: rzpOrd2, amount_paid: 24900, currency: 'INR', status: 'paid' } },
          payment: { entity: { id: rzpPay2, order_id: rzpOrd2, amount: 24900, currency: 'INR', status: 'captured' } },
        },
      };
      const validCap2 = {
        event: 'payment.captured',
        payload: { payment: { entity: { id: rzpPay2, order_id: rzpOrd2, amount: 24900, currency: 'INR', status: 'captured' } } },
      };

      const [r1, r2, r3] = await Promise.all([
        wReq('POST', '/api/payments/webhook', validOrderPaid, { 'x-razorpay-signature': signWith(webhookSecret, validOrderPaid) }),
        wReq('POST', '/api/payments/webhook', validCap2, { 'x-razorpay-signature': signWith(webhookSecret, validCap2) }),
        wReq('POST', '/api/payments/webhook', validOrderPaid, { 'x-razorpay-signature': signWith(webhookSecret, validOrderPaid) }),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 200);

      const ord2 = await Order.find({ 'payment.razorpay_order_id': rzpOrd2 }).lean();
      assert.equal(ord2.length, 1, 'Concurrent order.paid + payment.captured must create EXACTLY 1 Order');
      orderIds.push(ord2[0].orderId);
      assert.equal((await Product.findById(testProd._id).lean()).stock, 18, 'Stock must be deducted ONCE');
    } finally {
      if (orderIds.length) await Order.deleteMany({ orderId: { $in: orderIds } }).catch(() => {});
      if (sessionIds.length) await PaymentSession.deleteMany({ sessionId: { $in: sessionIds } }).catch(() => {});
      if (rzpOrderIds.length) await PaymentAuditLog.deleteMany({ razorpayOrderId: { $in: rzpOrderIds } }).catch(() => {});
      await cleanupTestTelemetry(TEST_RUN_STARTED_AT, rzpOrderIds);
      if (testProd) await Product.deleteOne({ _id: testProd._id }).catch(() => {});
    }
  });
});

describe('Kumari Special & Multi-Category Product System Tests', () => {
  const adminToken = jwt.sign({ id: '507f1f77bcf86cd799439099', email: 'admin@swamybakery.com', role: 'admin' }, process.env.JWT_SECRET);
  let mcServer;
  let mcBaseUrl;

  function mcReq(method, reqPath, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(reqPath, mcBaseUrl);
      const payload = body !== null ? JSON.stringify(body) : null;
      const req = http.request(
        url,
        {
          method,
          headers: {
            ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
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
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  before(async () => {
    const mongoose = require('mongoose');
    if (mongoose.connection.readyState === 0) {
      const uri = (process.env.MONGO_URI || process.env.MONGODB_URI || '').replace(/^["']|["']$/g, '').trim();
      if (uri) await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    }
    await new Promise((resolve) => {
      mcServer = app.listen(0, () => {
        mcBaseUrl = `http://127.0.0.1:${mcServer.address().port}`;
        resolve();
      });
    });
  });

  after(() => new Promise((resolve) => {
    const mongoose = require('mongoose');
    mcServer.close(() => {
      mongoose.connection.close().catch(() => {}).finally(resolve);
    });
  }));

  it('GET / renders Kanyakumari Special carousel slide with optimized WebP hero and CTA to /category/kumari-special', async () => {
    const res = await mcReq('GET', '/');
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('A TASTE OF OUR HOMELAND'), 'Homepage must include small label');
    assert.ok(res.text.includes('Kanyakumari Special'), 'Homepage must include Kanyakumari Special heading');
    assert.ok(res.text.includes('Discover the authentic flavours of Kanyakumari with traditional snacks and delicious local favourites.'));
    assert.ok(res.text.includes('Explore Kanyakumari Special'));
    assert.ok(res.text.includes('href="/category/kumari-special"'));
    assert.ok(res.text.includes('/assets/hero-kanyakumari.webp'));
    assert.ok(res.text.includes('/assets/hero-kanyakumari-mobile.webp'));
    assert.equal(res.text.includes('Madras Mixture & Murukku'), false, 'Old slide heading must be replaced');
    assert.equal(res.text.includes('Shop Savouries'), false, 'Old slide CTA must be replaced');
  });

  it('GET /category/kumari-special serves SEO title, meta description, canonical, OG tags & Breadcrumb+CollectionPage JSON-LD', async () => {
    const res = await mcReq('GET', '/category/kumari-special');
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('<title>Kumari Special Snacks | Swamy Bakery</title>'));
    assert.ok(res.text.includes('Discover authentic Kanyakumari special snacks, banana chips and traditional favourites from Swamy Bakery.'));
    assert.ok(res.text.includes('href="https://swamybakery.in/category/kumari-special"'));
    assert.ok(res.text.includes('property="og:url" content="https://swamybakery.in/category/kumari-special"'));
    assert.ok(res.text.includes('hero-kanyakumari.webp'));
    assert.ok(res.text.includes('"@type":"BreadcrumbList"'));
    assert.ok(res.text.includes('"@type":"CollectionPage"'));
    assert.ok(res.text.includes('"name":"Kanyakumari Special"'));
    assert.ok(res.text.includes('"alternateName":"Kumari Special"'));
  });

  it('GET /sitemap.xml includes /category/kumari-special exactly once with no duplicate category URLs', async () => {
    const res = await mcReq('GET', '/sitemap.xml');
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('<loc>https://swamybakery.in/category/kumari-special</loc>'));
    const locs = [...res.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
    assert.equal(new Set(locs).size, locs.length, 'Sitemap must have zero duplicate URLs');
    assert.equal(locs.filter(u => u.endsWith('/category/kumari-special')).length, 1);
  });

  it('Storefront multi-category queries return the same Banana chips product ID under both Chips and Kumari Special with pagination and zero duplicates', async (t) => {
    const mongoose = require('mongoose');
    if (mongoose.connection.readyState !== 1) return t.skip('MongoDB unavailable');

    const [chipsRes, kumariSlugRes, kumariNameRes, pageRes, searchRes] = await Promise.all([
      mcReq('GET', '/api/products?category=chips'),
      mcReq('GET', '/api/products?category=kumari-special'),
      mcReq('GET', '/api/products?category=Kumari%20Special'),
      mcReq('GET', '/api/products?category=kumari-special&page=1&limit=1'),
      mcReq('GET', '/api/products?search=banana'),
    ]);

    assert.equal(chipsRes.status, 200);
    assert.equal(kumariSlugRes.status, 200);
    assert.equal(kumariNameRes.status, 200);
    assert.equal(pageRes.status, 200);
    assert.equal(searchRes.status, 200);

    assert.equal(kumariSlugRes.body.categoryMeta?.name, 'Kumari Special');
    assert.equal(kumariSlugRes.body.categoryMeta?.slug, 'kumari-special');
    assert.equal(kumariSlugRes.body.categoryMeta?.displayHeading, 'Kanyakumari Special');

    const chipsBanana = chipsRes.body.products.find(p => /banana chips/i.test(p.name));
    const kumariBanana = kumariSlugRes.body.products.find(p => /banana chips/i.test(p.name));
    assert.ok(chipsBanana, 'Banana chips must appear in Chips category');
    assert.ok(kumariBanana, 'Banana chips must appear in Kumari Special category');
    assert.equal(String(chipsBanana._id), String(kumariBanana._id), 'Both categories must reference the exact same MongoDB product ID');

    // No duplicate product IDs in any listing
    for (const r of [chipsRes, kumariSlugRes, kumariNameRes, searchRes]) {
      const ids = r.body.products.map(p => String(p._id));
      assert.equal(new Set(ids).size, ids.length, 'Product listing must not contain duplicate cards');
    }

    // Pagination check
    assert.equal(pageRes.body.count, 1);
    assert.ok(pageRes.body.pagination.total >= 1);
    assert.equal(pageRes.body.pagination.limit, 1);
  });

  it('Admin multi-category CRUD, invalid category ID rejection, and immediate cache invalidation', async (t) => {
    const mongoose = require('mongoose');
    if (mongoose.connection.readyState !== 1) return t.skip('MongoDB unavailable');

    const Category = require('../models/Category');
    const Product = require('../models/Product');
    const authHdr = { Authorization: `Bearer ${adminToken}` };

    const catsRes = await mcReq('GET', '/api/categories');
    assert.equal(catsRes.status, 200);
    const chipsCat = catsRes.body.categories.find(c => c.slug === 'chips' || /^chips$/i.test(c.name));
    const kumariCat = catsRes.body.categories.find(c => c.slug === 'kumari-special' || /^kumari special$/i.test(c.name));
    const mixtureCat = catsRes.body.categories.find(c => c.slug === 'mixture' || /^mixture$/i.test(c.name));
    assert.ok(chipsCat && kumariCat && mixtureCat, 'Base categories Chips, mixture, and Kumari Special must exist');

    // Duplicate category creation must be rejected (409)
    const dupCatRes = await mcReq('POST', '/api/categories', { name: 'kumari special' }, authHdr);
    assert.equal(dupCatRes.status, 409);

    // Reject malformed category ID, non-existent ObjectId, and empty array
    const badFmt = await mcReq('POST', '/api/products', { name: 'Invalid Cat Test', price: 300, categories: ['not-an-objectid'] }, authHdr);
    assert.equal(badFmt.status, 400);
    const missingId = await mcReq('POST', '/api/products', { name: 'Missing Cat Test', price: 300, categories: [new mongoose.Types.ObjectId().toString()] }, authHdr);
    assert.equal(missingId.status, 400);
    const emptyArr = await mcReq('POST', '/api/products', { name: 'Empty Cat Test', price: 300, categories: [] }, authHdr);
    assert.equal(emptyArr.status, 400);

    let createdId = null;
    try {
      // Warm cache first
      await mcReq('GET', '/api/products?category=kumari-special');
      const warmHit = await mcReq('GET', '/api/products?category=kumari-special');
      assert.equal(warmHit.headers['x-cache'], 'HIT');
      const initialKumariTotal = warmHit.body.pagination.total;

      // 1. Create product with TWO categories: Chips + Kumari Special
      const createRes = await mcReq('POST', '/api/products', {
        name: 'Test Nendran Multi-Cat Chips',
        pricePerKg: 480,
        price: 480,
        stock: 25,
        categories: [String(chipsCat._id), String(kumariCat._id)],
      }, authHdr);
      assert.equal(createRes.status, 201);
      createdId = String(createRes.body.product._id);
      assert.equal(createRes.body.product.categories.length, 2);
      assert.deepEqual(createRes.body.product.categoryNames, [chipsCat.name, kumariCat.name]);

      // Cache must be invalidated immediately (MISS) and new product appears in BOTH categories with same ID
      const afterCreateKumari = await mcReq('GET', '/api/products?category=kumari-special');
      assert.equal(afterCreateKumari.headers['x-cache'], 'MISS');
      assert.equal(afterCreateKumari.body.pagination.total, initialKumariTotal + 1);
      assert.ok(afterCreateKumari.body.products.some(p => String(p._id) === createdId));

      const afterCreateChips = await mcReq('GET', '/api/products?category=chips');
      assert.ok(afterCreateChips.body.products.some(p => String(p._id) === createdId));

      // Category counts must also be invalidated and updated immediately
      const catsAfterCreate = await mcReq('GET', '/api/categories');
      assert.equal(catsAfterCreate.headers['x-cache'], 'MISS');
      const kumariAfterCreate = catsAfterCreate.body.categories.find(c => String(c._id) === String(kumariCat._id));
      assert.equal(kumariAfterCreate.productCount, initialKumariTotal + 1);

      // 2. Edit product: add Mixture, remove Kumari Special
      const updateRes = await mcReq('PUT', `/api/products/${createdId}`, {
        categories: [String(chipsCat._id), String(mixtureCat._id)],
      }, authHdr);
      assert.equal(updateRes.status, 200);
      assert.equal(updateRes.body.product.categories.length, 2);
      assert.deepEqual(updateRes.body.product.categoryNames, [chipsCat.name, mixtureCat.name]);

      // Immediately disappears from Kumari Special & appears in Mixture
      const kumariAfterRemove = await mcReq('GET', '/api/products?category=kumari-special');
      assert.equal(kumariAfterRemove.headers['x-cache'], 'MISS');
      assert.equal(kumariAfterRemove.body.products.some(p => String(p._id) === createdId), false);
      assert.equal(kumariAfterRemove.body.pagination.total, initialKumariTotal);

      const mixtureAfterAdd = await mcReq('GET', '/api/products?category=mixture');
      assert.ok(mixtureAfterAdd.body.products.some(p => String(p._id) === createdId));

      // Verify single MongoDB document (no duplicates) & unchanged stock/price
      const docs = await Product.find({ _id: createdId }).lean();
      assert.equal(docs.length, 1);
      assert.equal(docs[0].stock, 25);
      assert.equal(docs[0].price, 480);

      // Verify Category collection count unchanged
      assert.ok((await Category.countDocuments({ slug: 'kumari-special' })) === 1);
    } finally {
      if (createdId) {
        await mcReq('DELETE', `/api/products/${createdId}`, null, authHdr).catch(() => {});
      }
      await cleanupTestTelemetry();
    }
  });
});

describe('Shiprocket Isolation, Test-Mode Blocking & Live Sync Safeguard Tests', () => {
  const mongoose = require('mongoose');
  const Order = require('../models/Order');
  const Product = require('../models/Product');
  const PaymentSession = require('../models/PaymentSession');
  const { finalizePaidSession } = require('../services/orderFinalizer');
  const adminToken = jwt.sign({ id: '507f1f77bcf86cd799439098', email: 'admin@swamybakery.com', role: 'admin' }, process.env.JWT_SECRET);
  let srServer;
  let srBaseUrl;

  function srReq(method, reqPath, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(reqPath, srBaseUrl);
      const payload = body !== null ? JSON.stringify(body) : null;
      const req = http.request(
        url,
        {
          method,
          headers: {
            ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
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
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  before(async () => {
    if (mongoose.connection.readyState === 0) {
      const uri = (process.env.MONGO_URI || process.env.MONGODB_URI || '').replace(/^["']|["']$/g, '').trim();
      if (uri) await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    }
    await new Promise((resolve) => {
      srServer = app.listen(0, () => {
        srBaseUrl = `http://127.0.0.1:${srServer.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    installDefaultShiprocketMock();
    await cleanupTestTelemetry();
    await new Promise((resolve) => {
      srServer.close(() => {
        mongoose.connection.close().catch(() => {}).finally(resolve);
      });
    });
  });

  it('blocks real Shiprocket authentication under NODE_ENV=test', async () => {
    await assert.rejects(() => getSRToken(true), /disabled in NODE_ENV=test/i);
  });

  it('blocks test-mode and unpaid orders from Shiprocket while allowing genuine live paid orders via mock injection', async (t) => {
    if (mongoose.connection.readyState !== 1) return t.skip('MongoDB unavailable');

    const ts = Date.now();
    const createdOrderIds = [];
    const createdSessionIds = [];
    const createdRzpOrderIds = [];
    let testProd = null;

    const mockCalls = [];
    setShiprocketSyncForTest(async (order, payload) => {
      mockCalls.push({ orderId: order.orderId, mode: order.payment?.mode, payload });
      return {
        order_id: `SR-LIVE-MOCK-${ts}`,
        shipment_id: `SHP-LIVE-MOCK-${ts}`,
        awb_code: `AWB${String(ts).slice(-6)}`,
        courier_name: 'Delhivery Surface',
        status: 'Order Created',
      };
    });

    try {
      testProd = await Product.create({
        name: `SR Guard Murukku ${ts}`,
        category: 'mixture',
        price: 400,
        pricePerKg: 400,
        stock: 20,
        active: true,
      });

      const validAddr = {
        firstName: 'Live',
        lastName: 'Guard',
        phone: '9876543210',
        email: `srtest_${ts}@example.com`,
        line1: '12 Market Road',
        city: 'Nagercoil',
        state: 'Tamil Nadu',
        pincode: '629802',
      };
      const items = [{ id: testProd._id.toString(), name: testProd.name, price: 200, weight: '500g', weightGrams: 500, qty: 1 }];

      // 1. Unpaid order must NEVER sync to Shiprocket
      const unpaidId = `SWM-SRTEST-UNPAID-${ts}`;
      await Order.create({
        orderId: unpaidId,
        items,
        address: validAddr,
        payment: { method: 'online', status: 'pending', mode: 'live' },
        subtotal: 200,
        deliveryCharge: 0,
        total: 200,
        status: 'confirmed',
      });
      createdOrderIds.push(unpaidId);
      const unpaidSync = await syncOrderToShiprocket(unpaidId);
      assert.equal(unpaidSync.synced, false);
      assert.equal(unpaidSync.skipped, true);
      assert.equal(mockCalls.length, 0, 'Unpaid order must make 0 Shiprocket calls');

      // 2. Test-mode paid order must be BLOCKED from Shiprocket sync
      const rzpTestOrd = `order_srtest_testmode_${ts}`;
      const rzpTestPay = `pay_srtest_testmode_${ts}`;
      createdRzpOrderIds.push(rzpTestOrd);
      const testSess = await PaymentSession.create({
        sessionId: `PS-SRTEST-TEST-${ts}`,
        razorpayOrderId: rzpTestOrd,
        mode: 'test',
        items,
        address: validAddr,
        subtotal: 200,
        deliveryCharge: 0,
        total: 200,
        status: 'created',
      });
      createdSessionIds.push(testSess.sessionId);

      const testFinalized = await finalizePaidSession({
        razorpayOrderId: rzpTestOrd,
        razorpayPaymentId: rzpTestPay,
        verifiedAmountPaise: 20000,
        verifiedCurrency: 'INR',
      });
      createdOrderIds.push(testFinalized.order.orderId);
      assert.equal(testFinalized.order.shiprocketSyncStatus, 'skipped');
      assert.equal(mockCalls.length, 0, 'Test-mode order must NEVER trigger Shiprocket sync');

      // POST /api/shiprocket/retry-failed must also ignore test-mode and unpaid orders
      const retryRes = await srReq('POST', '/api/shiprocket/retry-failed', {}, { Authorization: `Bearer ${adminToken}` });
      assert.equal(retryRes.status, 200);
      assert.equal(retryRes.body.attempted, 0, 'retry-failed must skip test-mode and unpaid orders');
      assert.equal(mockCalls.length, 0);

      // 3. Genuine LIVE paid order MUST synchronize cleanly via Shiprocket (mocked here) and stay idempotent
      const rzpLiveOrd = `order_srtest_livemode_${ts}`;
      const rzpLivePay = `pay_srtest_livemode_${ts}`;
      createdRzpOrderIds.push(rzpLiveOrd);
      const liveSess = await PaymentSession.create({
        sessionId: `PS-SRTEST-LIVE-${ts}`,
        razorpayOrderId: rzpLiveOrd,
        mode: 'live',
        items,
        address: validAddr,
        subtotal: 200,
        deliveryCharge: 0,
        total: 200,
        status: 'created',
      });
      createdSessionIds.push(liveSess.sessionId);

      const liveFinalized = await finalizePaidSession({
        razorpayOrderId: rzpLiveOrd,
        razorpayPaymentId: rzpLivePay,
        verifiedAmountPaise: 20000,
        verifiedCurrency: 'INR',
      });
      createdOrderIds.push(liveFinalized.order.orderId);
      assert.equal(liveFinalized.order.status, 'confirmed');
      assert.equal(liveFinalized.order.payment.mode, 'live');
      assert.equal(liveFinalized.order.shiprocketSyncStatus, 'synced');
      assert.equal(liveFinalized.order.shiprocketOrderId, `SR-LIVE-MOCK-${ts}`);
      assert.equal(mockCalls.length, 1, 'Genuine live paid order must trigger Shiprocket sync exactly ONCE');

      // Duplicate sync call must be idempotent (no 2nd call)
      const dupSync = await syncOrderToShiprocket(liveFinalized.order.orderId);
      assert.equal(dupSync.synced, true);
      assert.equal(dupSync.duplicate, true);
      assert.equal(mockCalls.length, 1, 'Repeated sync must not create duplicate Shiprocket shipment');
    } finally {
      installDefaultShiprocketMock();
      if (createdOrderIds.length) await Order.deleteMany({ orderId: { $in: createdOrderIds } }).catch(() => {});
      if (createdSessionIds.length) await PaymentSession.deleteMany({ sessionId: { $in: createdSessionIds } }).catch(() => {});
      await cleanupTestTelemetry(TEST_RUN_STARTED_AT, createdRzpOrderIds);
      if (testProd) await Product.deleteOne({ _id: testProd._id }).catch(() => {});
    }
  });
});
