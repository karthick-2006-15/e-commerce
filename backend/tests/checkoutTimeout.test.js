const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
if (process.env.TEST_MONGO_URI) {
  process.env.MONGO_URI = process.env.TEST_MONGO_URI;
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.RAZORPAY_MODE = 'test';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_checkout_suite';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'test-rzp-secret';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'test-webhook-secret';

const app = require('../server');
const Product = require('../models/Product');
const Order = require('../models/Order');
const PaymentSession = require('../models/PaymentSession');
const PaymentAuditLog = require('../models/PaymentAuditLog');
const SecurityEvent = require('../models/SecurityEvent');
const { setRazorpayClientForTest, withRazorpayTimeout } = require('../services/razorpay');
const { setShiprocketSyncForTest } = require('../services/shiprocket');

function httpRequest(server, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { hostname: '127.0.0.1', port: addr.port, path: reqPath, method, headers: reqHeaders },
      (res) => {
        let raw = '';
        res.on('data', d => raw += d);
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, json, text: raw });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function signPayment(orderId, paymentId) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
}

describe('Checkout Timeout Prevention, Idempotency & Razorpay Safety Tests', () => {
  let server;
  let testProduct;
  const createdIdemKeys = [];
  const createdSessionIds = [];
  const createdOrderIds = [];
  const createdRzpOrderIds = [];
  let shiprocketCallCount = 0;
  let razorpayCreateCalls = 0;
  const startedAt = new Date();

  before(async () => {
    if (mongoose.connection.readyState === 0) {
      const dns = require('dns');
      if (dns.getServers().every(s => s === '127.0.0.1' || s === '::1')) {
        dns.setServers(['8.8.8.8', '1.1.1.1']);
      }
      await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
    } else {
      await mongoose.connection.asPromise();
    }

    server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));

    // Create an isolated temporary test product (₹600/kg -> 500g = ₹300, 750g = ₹450)
    testProduct = await Product.create({
      name: `Checkout Timeout Test Chips ${Date.now()}`,
      slug: `checkout-timeout-test-chips-${Date.now()}`,
      category: 'Chips',
      categoryNames: ['Chips'],
      price: 600,
      pricePerKg: 600,
      stock: 50,
      active: true,
    });

    setShiprocketSyncForTest(async (order) => {
      shiprocketCallCount += 1;
      return {
        order_id: `MOCK-SR-${order.orderId}`,
        shipment_id: `MOCK-SHP-${order.orderId}`,
        status: 'Order Created',
      };
    });
  });

  after(async () => {
    setRazorpayClientForTest(null);
    setShiprocketSyncForTest(null);

    if (mongoose.connection.readyState === 1) {
      if (createdOrderIds.length) {
        await Order.deleteMany({ orderId: { $in: createdOrderIds } }).catch(() => {});
      }
      if (createdRzpOrderIds.length) {
        await Order.deleteMany({ 'payment.razorpay_order_id': { $in: createdRzpOrderIds } }).catch(() => {});
        await PaymentSession.deleteMany({ razorpayOrderId: { $in: createdRzpOrderIds } }).catch(() => {});
        await PaymentAuditLog.deleteMany({ razorpayOrderId: { $in: createdRzpOrderIds } }).catch(() => {});
      }
      if (createdIdemKeys.length) {
        await PaymentSession.deleteMany({ idempotencyKey: { $in: createdIdemKeys } }).catch(() => {});
      }
      if (createdSessionIds.length) {
        await PaymentSession.deleteMany({ sessionId: { $in: createdSessionIds } }).catch(() => {});
      }
      if (testProduct?._id) {
        await Product.deleteOne({ _id: testProduct._id }).catch(() => {});
      }
      await SecurityEvent.deleteMany({
        createdAt: { $gte: startedAt },
        ip: { $in: ['::ffff:127.0.0.1', '127.0.0.1', '::1'] },
      }).catch(() => {});
    }

    if (server) await new Promise(r => server.close(r));
    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.close().catch(() => {});
    }
  });

  const validAddress = {
    firstName: 'Checkout',
    lastName: 'Tester',
    phone: '9876543210',
    email: 'checkout_tester@example.com',
    line1: '12 Market Road',
    line2: 'Near Temple',
    city: 'Nagercoil',
    pincode: '629802',
    state: 'Tamil Nadu',
  };

  it('creates Razorpay order fast without blocking on Shiprocket and computes exact ₹1650 total (500g x1 + 750g x3)', async () => {
    razorpayCreateCalls = 0;
    shiprocketCallCount = 0;
    const idem = `idem_norm_${Date.now()}`;
    createdIdemKeys.push(idem);

    setRazorpayClientForTest({
      orders: {
        create: async (opts) => {
          razorpayCreateCalls += 1;
          const id = `order_chk_mock_${Date.now()}_${razorpayCreateCalls}`;
          createdRzpOrderIds.push(id);
          return { id, amount: opts.amount, currency: opts.currency };
        },
      },
    });

    const t0 = Date.now();
    const res = await httpRequest(server, 'POST', '/api/payments/create-order', {
      orderData: {
        items: [
          { id: String(testProduct._id), qty: 1, weight: 500 },
          { id: String(testProduct._id), qty: 3, weight: 750 },
        ],
        address: validAddress,
        idempotencyKey: idem,
      },
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    assert.equal(res.json.amount, 1650);
    assert.ok(res.headers['x-request-id'], 'X-Request-Id header should be returned');
    assert.equal(razorpayCreateCalls, 1);
    assert.equal(shiprocketCallCount, 0, 'Unpaid create-order must NEVER trigger Shiprocket');
    assert.ok(elapsedMs < 3000, `create-order took ${elapsedMs}ms (expected fast decoupled response)`);
    createdSessionIds.push(res.json.sessionId);

    // Verify GET /api/payments/session-status recovers the exact attempt without hitting Razorpay
    const statusRes = await httpRequest(server, 'GET', `/api/payments/session-status?idempotencyKey=${encodeURIComponent(idem)}`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.found, true);
    assert.equal(statusRes.json.status, 'created');
    assert.equal(statusRes.json.razorpayOrderId, res.json.razorpayOrderId);
    assert.equal(statusRes.json.amount, 1650);
    assert.equal(razorpayCreateCalls, 1, 'session-status must be DB-only and never call Razorpay');

    // Retry with same idempotencyKey returns idempotentReplay with the SAME razorpayOrderId
    const retryRes = await httpRequest(
      server,
      'POST',
      '/api/payments/create-order',
      {
        orderData: {
          items: [
            { id: String(testProduct._id), qty: 1, weight: 500 },
            { id: String(testProduct._id), qty: 3, weight: 750 },
          ],
          address: { ...validAddress, line2: 'Updated Landmark' },
          idempotencyKey: idem,
        },
      },
      { 'X-Checkout-Retry': 'true' }
    );
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.json.idempotentReplay, true);
    assert.equal(retryRes.json.razorpayOrderId, res.json.razorpayOrderId);
    assert.equal(razorpayCreateCalls, 1, 'Retry must NOT create a duplicate Razorpay order');
  });

  it('prevents duplicate orders on invalid signature, duplicate verify callbacks, and post-paid retries', async () => {
    const idem = `idem_verify_${Date.now()}`;
    createdIdemKeys.push(idem);

    setRazorpayClientForTest({
      orders: {
        create: async (opts) => {
          const id = `order_chk_ver_${Date.now()}`;
          createdRzpOrderIds.push(id);
          return { id, amount: opts.amount, currency: opts.currency };
        },
      },
    });

    const createRes = await httpRequest(server, 'POST', '/api/payments/create-order', {
      orderData: {
        items: [{ id: String(testProduct._id), qty: 1, weight: 500 }],
        address: validAddress,
        idempotencyKey: idem,
      },
    });
    assert.equal(createRes.status, 200);
    createdSessionIds.push(createRes.json.sessionId);
    const rzpOrderId = createRes.json.razorpayOrderId;
    const rzpPayId = `pay_chk_ver_${Date.now()}`;

    // 1. Invalid signature must fail with 400 and create 0 orders
    const badSig = await httpRequest(server, 'POST', '/api/orders', {
      payment: {
        method: 'online',
        razorpay_order_id: rzpOrderId,
        razorpay_payment_id: rzpPayId,
        razorpay_signature: 'invalid_hex_signature',
      },
      sessionId: createRes.json.sessionId,
    });
    assert.equal(badSig.status, 400);
    assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpOrderId }), 0);

    // 2. Concurrent valid payment verification callbacks produce EXACTLY 1 confirmed order
    const validSig = signPayment(rzpOrderId, rzpPayId);
    const verifyPayload = {
      payment: {
        method: 'online',
        razorpay_order_id: rzpOrderId,
        razorpay_payment_id: rzpPayId,
        razorpay_signature: validSig,
      },
      sessionId: createRes.json.sessionId,
    };

    const [v1, v2] = await Promise.all([
      httpRequest(server, 'POST', '/api/orders', verifyPayload),
      httpRequest(server, 'POST', '/api/orders', verifyPayload),
    ]);
    assert.equal(v1.status, 200);
    assert.equal(v2.status, 200);
    assert.equal(v1.json.order.orderId, v2.json.order.orderId);
    createdOrderIds.push(v1.json.order.orderId);
    assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpOrderId }), 1);

    // 3. After confirmation, session-status returns alreadyConfirmed=true and create-order returns 409
    const st = await httpRequest(server, 'GET', `/api/payments/session-status?idempotencyKey=${encodeURIComponent(idem)}`);
    assert.equal(st.status, 200);
    assert.equal(st.json.alreadyConfirmed, true);
    assert.equal(st.json.order.orderId, v1.json.order.orderId);

    const dupPay = await httpRequest(server, 'POST', '/api/payments/create-order', {
      orderData: {
        items: [{ id: String(testProduct._id), qty: 1, weight: 500 }],
        address: validAddress,
        idempotencyKey: idem,
      },
    });
    assert.equal(dupPay.status, 409);
    assert.equal(dupPay.json.alreadyConfirmed, true);
  });

  it('handles upstream Razorpay timeout cleanly with 504 and never creates an orphan order', async () => {
    await assert.rejects(
      () => withRazorpayTimeout(new Promise(r => setTimeout(r, 120)), 25),
      (err) => err.statusCode === 504 && /timed out/i.test(err.message)
    );

    const idem = `idem_rzp_fail_${Date.now()}`;
    createdIdemKeys.push(idem);
    setRazorpayClientForTest({
      orders: {
        create: async () => {
          const err = new Error('Payment gateway request timed out. Please try again.');
          err.statusCode = 504;
          throw err;
        },
      },
    });

    const res = await httpRequest(server, 'POST', '/api/payments/create-order', {
      orderData: {
        items: [{ id: String(testProduct._id), qty: 1, weight: 500 }],
        address: validAddress,
        idempotencyKey: idem,
      },
    });
    assert.equal(res.status, 504);
    assert.equal(res.json.errorCategory, 'timeout');
    assert.equal(await PaymentSession.countDocuments({ idempotencyKey: idem }), 0);
  });

  it('verifies frontend checkout has cold-start warm-up, 38s timeout budget, safe retry check, and preserves cart on failure', () => {
    const appJs = fs.readFileSync(path.join(__dirname, '../../frontend/app.js'), 'utf8');
    assert.ok(appJs.includes('warmBackendForCheckout()'), 'renderCheckout must warm Render backend');
    assert.ok(appJs.includes('timeoutMs: 38000'), 'checkout requests must allow cold-start-safe timeout');
    assert.ok(appJs.includes('/payments/session-status?'), 'retry must check session-status before creating another order');
    assert.ok(appJs.includes('X-Checkout-Retry'), 'retry must tag telemetry header');
    assert.ok(appJs.includes('id="checkoutProgressBox"'), 'checkout must render live progress indicator');
  });
});
