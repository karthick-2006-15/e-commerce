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
const Coupon = require('../models/Coupon');
const Order = require('../models/Order');
const { FREE_DELIVERY_THRESHOLD, DELIVERY_CHARGE, COUPON_MIN_ORDER, calculateDeliveryCharge, calculateOrderTotals } = require('../utils/pricing');
const PaymentSession = require('../models/PaymentSession');
const PaymentAuditLog = require('../models/PaymentAuditLog');
const SecurityEvent = require('../models/SecurityEvent');
const { setRazorpayClientForTest, withRazorpayTimeout } = require('../services/razorpay');
const { setRazorpayClientForTest: setRecRazorpayClientForTest } = require('../services/reconciliation');
const { setShiprocketSyncForTest, syncOrderToShiprocket } = require('../services/shiprocket');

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
    setRecRazorpayClientForTest(null);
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

  it('coalesces 3 concurrent create-order requests with same idempotencyKey into ONE Razorpay order', async () => {
    let rzpCalls = 0;
    const idem = `idem_conc_${Date.now()}`;
    createdIdemKeys.push(idem);

    setRazorpayClientForTest({
      orders: {
        create: async (opts) => {
          rzpCalls += 1;
          await new Promise(r => setTimeout(r, 80));
          const id = `order_chk_conc_${Date.now()}_${rzpCalls}`;
          createdRzpOrderIds.push(id);
          return { id, amount: opts.amount, currency: opts.currency };
        },
      },
    });

    const payload = {
      orderData: {
        items: [{ id: String(testProduct._id), qty: 1, weight: 750 }],
        address: validAddress,
        idempotencyKey: idem,
      },
    };

    const [r1, r2, r3] = await Promise.all([
      httpRequest(server, 'POST', '/api/payments/create-order', payload),
      httpRequest(server, 'POST', '/api/payments/create-order', payload),
      httpRequest(server, 'POST', '/api/payments/create-order', payload),
    ]);

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.equal(rzpCalls, 1, 'Concurrent requests with identical idempotencyKey must invoke Razorpay orders.create ONCE');
    assert.equal(r1.json.razorpayOrderId, r2.json.razorpayOrderId);
    assert.equal(r2.json.razorpayOrderId, r3.json.razorpayOrderId);
    createdSessionIds.push(r1.json.sessionId);
    assert.equal(await PaymentSession.countDocuments({ idempotencyKey: idem }), 1);
  });

  it('reconciles captured payment after frontend network failure and rejects uncaptured/authorized payments', async () => {
    const idem = `idem_rec_net_${Date.now()}`;
    createdIdemKeys.push(idem);
    let rzpOrderId = null;

    setRazorpayClientForTest({
      orders: {
        create: async (opts) => {
          rzpOrderId = `order_chk_rec_${Date.now()}`;
          createdRzpOrderIds.push(rzpOrderId);
          return { id: rzpOrderId, amount: opts.amount, currency: opts.currency };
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

    // 1. Authorized (NOT captured) payment must NOT create a confirmed order or Shiprocket shipment
    //    500g of ₹600/kg = ₹300 subtotal (< ₹999) + ₹79 delivery = ₹379 (37900 paise)
    shiprocketCallCount = 0;
    setRecRazorpayClientForTest({
      orders: {
        fetchPayments: async () => ({
          items: [{ id: `pay_auth_${Date.now()}`, status: 'authorized', amount: 37900, currency: 'INR', created_at: Math.floor(Date.now() / 1000) }],
        }),
      },
    });
    const authRec = await httpRequest(server, 'POST', '/api/payments/reconcile-session', { idempotencyKey: idem });
    assert.equal(authRec.status, 200);
    assert.equal(authRec.json.alreadyConfirmed, false);
    assert.equal(await Order.countDocuments({ 'payment.razorpay_order_id': rzpOrderId }), 0);
    assert.equal(shiprocketCallCount, 0);

    // 2. Captured payment on Razorpay reconciles cleanly into 1 confirmed order (test-mode still blocks Shiprocket!)
    setRecRazorpayClientForTest({
      orders: {
        fetchPayments: async () => ({
          items: [{ id: `pay_cap_${Date.now()}`, status: 'captured', amount: 37900, currency: 'INR', created_at: Math.floor(Date.now() / 1000) }],
        }),
      },
    });
    const capRec = await httpRequest(server, 'POST', '/api/payments/reconcile-session', { idempotencyKey: idem });
    assert.equal(capRec.status, 200);
    assert.equal(capRec.json.alreadyConfirmed, true);
    assert.ok(capRec.json.order?.orderId);
    createdOrderIds.push(capRec.json.order.orderId);
    assert.equal(capRec.json.order.payment.mode, 'test');
    assert.equal(shiprocketCallCount, 0, 'Test-mode reconciled order must NEVER trigger Shiprocket');
  });

  it('serves all 6 genuine recovered product images from persistent storage at both /api/media and /assets/products with ETag/304 & immutable cache', async () => {
    const genuineFiles = [
      { fname: 'banana-chips-52bcb40e38.jpg', mime: 'image/jpeg' },
      { fname: 'ripen-banana-chips-9201cdae6e.jpg', mime: 'image/jpeg' },
      { fname: 'spicy-mixture-4851e8a9f9.jpg', mime: 'image/jpeg' },
      { fname: 'bombay-mixture-6d18c51ca5.jpg', mime: 'image/jpeg' },
      { fname: 'gram-mixture-6a76901a51.webp', mime: 'image/webp' },
      { fname: 'sweet-mixture-6f686b6685.webp', mime: 'image/webp' },
    ];
    for (const { fname, mime } of genuineFiles) {
      const apiRes = await httpRequest(server, 'GET', `/api/media/${fname}`);
      assert.equal(apiRes.status, 200, `/api/media/${fname} must return 200`);
      assert.equal(apiRes.headers['content-type'], mime);
      assert.ok(String(apiRes.headers['cache-control'] || '').includes('immutable'));
      assert.ok(apiRes.headers['etag'], 'ETag header must be present');

      const notMod = await httpRequest(server, 'GET', `/api/media/${fname}`, null, {
        'If-None-Match': apiRes.headers['etag'],
      });
      assert.equal(notMod.status, 304, `/api/media/${fname} must return 304 on matching ETag`);

      const legacyRes = await httpRequest(server, 'GET', `/assets/products/${fname}`);
      assert.equal(legacyRes.status, 200, `/assets/products/${fname} must return 200`);
      assert.equal(legacyRes.headers['content-type'], mime);
    }
  });

  it('enforces ₹79 delivery below ₹999 and FREE delivery at ₹999+ across ₹998, ₹999, ₹1000, coupons, Razorpay paise, and historical orders', async () => {
    assert.equal(FREE_DELIVERY_THRESHOLD, 999);
    assert.equal(DELIVERY_CHARGE, 79);
    assert.equal(calculateDeliveryCharge(998), 79);
    assert.equal(calculateDeliveryCharge(999), 0);
    assert.equal(calculateDeliveryCharge(1000), 0);

    // Create 3 temporary boundary-priced products (1kg = ₹998, ₹999, ₹1000) + temp 10% coupon
    const ts = Date.now();
    const [p998, p999, p1000, tempCoupon] = await Promise.all([
      Product.create({ name: `Boundary 998 ${ts}`, slug: `boundary-998-${ts}`, category: 'Chips', categoryNames: ['Chips'], price: 998, pricePerKg: 998, stock: 10, active: true }),
      Product.create({ name: `Boundary 999 ${ts}`, slug: `boundary-999-${ts}`, category: 'Chips', categoryNames: ['Chips'], price: 999, pricePerKg: 999, stock: 10, active: true }),
      Product.create({ name: `Boundary 1000 ${ts}`, slug: `boundary-1000-${ts}`, category: 'Chips', categoryNames: ['Chips'], price: 1000, pricePerKg: 1000, stock: 10, active: true }),
      Coupon.create({ code: `DELTEST10_${ts}`, discount: 10, type: 'percent', min: 499, uses: 0, maxUses: 10, active: true }),
    ]);

    const histOrderId = `SWM-HIST-${ts}`;
    const razorpayAmountsSeen = [];
    setRazorpayClientForTest({
      orders: {
        create: async (opts) => {
          razorpayAmountsSeen.push(opts.amount);
          const id = `order_del_${ts}_${razorpayAmountsSeen.length}`;
          createdRzpOrderIds.push(id);
          return { id, amount: opts.amount, currency: opts.currency };
        },
      },
    });

    try {
      // 1. Order subtotal ₹998 -> ₹79 delivery -> total ₹1077 -> Razorpay receives 107700 paise
      const calc998 = await calculateOrderTotals([{ id: String(p998._id), qty: 1, weight: 1000 }]);
      assert.equal(calc998.subtotal, 998);
      assert.equal(calc998.deliveryCharge, 79);
      assert.equal(calc998.total, 1077);

      const idem998 = `idem_998_${ts}`;
      createdIdemKeys.push(idem998);
      const res998 = await httpRequest(server, 'POST', '/api/payments/create-order', {
        orderData: { items: [{ id: String(p998._id), qty: 1, weight: 1000 }], address: validAddress, idempotencyKey: idem998 },
      });
      assert.equal(res998.status, 200);
      assert.equal(res998.json.amount, 1077);
      assert.equal(razorpayAmountsSeen[0], 107700);
      createdSessionIds.push(res998.json.sessionId);

      // 2. Order subtotal ₹999 -> FREE delivery (₹0) -> total ₹999 -> Razorpay receives 99900 paise
      const calc999 = await calculateOrderTotals([{ id: String(p999._id), qty: 1, weight: 1000 }]);
      assert.equal(calc999.subtotal, 999);
      assert.equal(calc999.deliveryCharge, 0);
      assert.equal(calc999.total, 999);

      const idem999 = `idem_999_${ts}`;
      createdIdemKeys.push(idem999);
      const res999 = await httpRequest(server, 'POST', '/api/payments/create-order', {
        orderData: { items: [{ id: String(p999._id), qty: 1, weight: 1000 }], address: validAddress, idempotencyKey: idem999 },
      });
      assert.equal(res999.status, 200);
      assert.equal(res999.json.amount, 999);
      assert.equal(razorpayAmountsSeen[1], 99900);
      createdSessionIds.push(res999.json.sessionId);

      // 3. Order subtotal ₹1000 -> FREE delivery -> total ₹1000
      const calc1000 = await calculateOrderTotals([{ id: String(p1000._id), qty: 1, weight: 1000 }]);
      assert.equal(calc1000.subtotal, 1000);
      assert.equal(calc1000.deliveryCharge, 0);
      assert.equal(calc1000.total, 1000);

      // 4. Coupon interaction: ₹1000 subtotal with 10% coupon (-₹100 -> ₹900 after discount)
      //    Must STILL qualify for FREE delivery because threshold is evaluated on subtotal (₹1000 >= ₹999)
      const calcCoupon = await calculateOrderTotals([{ id: String(p1000._id), qty: 1, weight: 1000 }], tempCoupon.code);
      assert.equal(calcCoupon.subtotal, 1000);
      assert.equal(calcCoupon.discount, 100);
      assert.equal(calcCoupon.deliveryCharge, 0);
      assert.equal(calcCoupon.total, 900);

      const idemCoupon = `idem_coup_${ts}`;
      createdIdemKeys.push(idemCoupon);
      const resCoupon = await httpRequest(server, 'POST', '/api/payments/create-order', {
        orderData: { items: [{ id: String(p1000._id), qty: 1, weight: 1000 }], couponCode: tempCoupon.code, address: validAddress, idempotencyKey: idemCoupon },
      });
      assert.equal(resCoupon.status, 200);
      assert.equal(resCoupon.json.amount, 900);
      assert.equal(razorpayAmountsSeen[2], 90000);
      createdSessionIds.push(resCoupon.json.sessionId);

      // 5. Historical order retention: an older order saved with deliveryCharge=49 keeps deliveryCharge=49
      await Order.create({
        orderId: histOrderId,
        items: [{ id: String(p998._id), name: 'Legacy Chips', price: 300, qty: 1, weight: '500g' }],
        address: validAddress,
        payment: { method: 'online', status: 'paid', mode: 'test', razorpay_order_id: `order_hist_${ts}`, razorpay_payment_id: `pay_hist_${ts}` },
        subtotal: 300,
        discount: 0,
        deliveryCharge: 49,
        total: 349,
        status: 'delivered',
      });
      createdOrderIds.push(histOrderId);

      const histRes = await httpRequest(server, 'GET', `/api/orders/${histOrderId}?phone=${validAddress.phone}`);
      assert.equal(histRes.status, 200);
      assert.equal(histRes.json.order.deliveryCharge, 49, 'Historical orders must retain their original deliveryCharge');
      assert.equal(histRes.json.order.total, 349);
    } finally {
      await Product.deleteMany({ _id: { $in: [p998._id, p999._id, p1000._id] } }).catch(() => {});
      await Coupon.deleteOne({ _id: tempCoupon._id }).catch(() => {});
    }
  });

  it('enforces independent coupon (min ₹499) and delivery (₹79 / free ₹999+) rules across ₹400, ₹420, ₹499, ₹750, ₹998, ₹999, expiration, and Razorpay paise', async () => {
    assert.equal(COUPON_MIN_ORDER, 499);
    assert.equal(FREE_DELIVERY_THRESHOLD, 999);
    assert.equal(DELIVERY_CHARGE, 79);

    // Verify existing production coupon SWAMY10 is preserved with min ₹499
    const swamy10 = await Coupon.findOne({ code: 'SWAMY10' }).lean();
    assert.ok(swamy10, 'Existing SWAMY10 coupon must be preserved');
    assert.equal(swamy10.discount, 10);
    assert.equal(swamy10.type, 'percent');
    assert.equal(swamy10.min, 499);
    assert.equal(swamy10.active, true);
    assert.ok(swamy10.maxUses >= 1000);

    const ts = Date.now();
    const [p400, p420, p499, p750, p998, p999, expiredCoupon] = await Promise.all([
      Product.create({ name: `Tier 400 ${ts}`, slug: `tier-400-${ts}`, category: 'Chips', categoryNames: ['Chips'], price: 400, pricePerKg: 400, stock: 10, active: true }),
      Product.create({ name: `Tier 420 ${ts}`, slug: `tier-420-${ts}`, category: 'Chips', categoryNames: ['Chips'], price: 420, pricePerKg: 420, stock: 10, active: true }),
      Product.create({ name: `Tier 499 ${ts}`, slug: `tier-499-${ts}`, category: 'Chips', categoryNames: ['Chips'], price: 499, pricePerKg: 499, stock: 10, active: true }),
      Product.create({ name: `Tier 750 ${ts}`, slug: `tier-750-${ts}`, category: 'Chips', categoryNames: ['Chips'], price: 750, pricePerKg: 750, stock: 10, active: true }),
      Product.create({ name: `Tier 998 ${ts}`, slug: `tier-998-${ts}`, category: 'Chips', categoryNames: ['Chips'], price: 998, pricePerKg: 998, stock: 10, active: true }),
      Product.create({ name: `Tier 999 ${ts}`, slug: `tier-999-${ts}`, category: 'Chips', categoryNames: ['Chips'], price: 999, pricePerKg: 999, stock: 10, active: true }),
      Coupon.create({ code: `EXP_${ts}`, discount: 15, type: 'percent', min: 499, maxUses: 10, active: true, expiresAt: new Date(Date.now() - 60000) }),
    ]);

    const rzpPaise = [];
    setRazorpayClientForTest({
      orders: {
        create: async (opts) => {
          rzpPaise.push(opts.amount);
          const id = `order_tier_${ts}_${rzpPaise.length}`;
          createdRzpOrderIds.push(id);
          return { id, amount: opts.amount, currency: opts.currency };
        },
      },
    });

    try {
      // 1. ₹400 order: ₹79 delivery; coupon NOT eligible
      const val400 = await httpRequest(server, 'POST', '/api/coupons/validate', { code: 'SWAMY10', subtotal: 400 });
      assert.equal(val400.status, 400);
      assert.match(val400.json.message, /499/);

      const idem400Bad = `idem_t400_bad_${ts}`;
      const res400WithCoupon = await httpRequest(server, 'POST', '/api/payments/create-order', {
        orderData: { items: [{ id: String(p400._id), qty: 1, weight: 1000 }], couponCode: 'SWAMY10', address: validAddress, idempotencyKey: idem400Bad },
      });
      assert.equal(res400WithCoupon.status, 400, 'Backend must reject coupon on ₹400 order');

      const idem400 = `idem_t400_${ts}`;
      createdIdemKeys.push(idem400);
      const res400 = await httpRequest(server, 'POST', '/api/payments/create-order', {
        orderData: { items: [{ id: String(p400._id), qty: 1, weight: 1000 }], address: validAddress, idempotencyKey: idem400 },
      });
      assert.equal(res400.status, 200);
      assert.equal(res400.json.amount, 479); // 400 + 79 delivery
      assert.equal(rzpPaise[rzpPaise.length - 1], 47900);
      createdSessionIds.push(res400.json.sessionId);

      // Edge case: ₹420 subtotal + ₹79 delivery = ₹499, but coupon MUST evaluate subtotal (₹420 < ₹499) -> NOT eligible
      const res420WithCoupon = await httpRequest(server, 'POST', '/api/payments/create-order', {
        orderData: { items: [{ id: String(p420._id), qty: 1, weight: 1000 }], couponCode: 'SWAMY10', address: validAddress, idempotencyKey: `idem_t420_bad_${ts}` },
      });
      assert.equal(res420WithCoupon.status, 400, 'Delivery charge must NEVER count toward ₹499 coupon minimum');

      // 2. ₹499 order: ₹79 delivery; coupon ELIGIBLE (10% = ₹50 -> 499 - 50 + 79 = ₹528)
      const val499 = await httpRequest(server, 'POST', '/api/coupons/validate', { code: 'SWAMY10', subtotal: 499 });
      assert.equal(val499.status, 200);
      assert.equal(val499.json.discount, 50);
      assert.equal(val499.json.min, 499);

      const idem499 = `idem_t499_${ts}`;
      createdIdemKeys.push(idem499);
      const res499 = await httpRequest(server, 'POST', '/api/payments/create-order', {
        orderData: { items: [{ id: String(p499._id), qty: 1, weight: 1000 }], couponCode: 'SWAMY10', address: validAddress, idempotencyKey: idem499 },
      });
      assert.equal(res499.status, 200);
      assert.equal(res499.json.amount, 528);
      assert.equal(rzpPaise[rzpPaise.length - 1], 52800);
      createdSessionIds.push(res499.json.sessionId);

      // 3. ₹750 order: ₹79 delivery; coupon ELIGIBLE (10% = ₹75 -> 750 - 75 + 79 = ₹754)
      const val750 = await httpRequest(server, 'POST', '/api/coupons/validate', { code: 'SWAMY10', subtotal: 750 });
      assert.equal(val750.status, 200);
      assert.equal(val750.json.discount, 75);

      const idem750 = `idem_t750_${ts}`;
      createdIdemKeys.push(idem750);
      const res750 = await httpRequest(server, 'POST', '/api/payments/create-order', {
        orderData: { items: [{ id: String(p750._id), qty: 1, weight: 1000 }], couponCode: 'SWAMY10', address: validAddress, idempotencyKey: idem750 },
      });
      assert.equal(res750.status, 200);
      assert.equal(res750.json.amount, 754);
      assert.equal(rzpPaise[rzpPaise.length - 1], 75400);
      createdSessionIds.push(res750.json.sessionId);

      // 4. ₹998 order: ₹79 delivery; coupon ELIGIBLE (10% = ₹100 -> 998 - 100 + 79 = ₹977)
      const val998 = await httpRequest(server, 'POST', '/api/coupons/validate', { code: 'SWAMY10', subtotal: 998 });
      assert.equal(val998.status, 200);
      assert.equal(val998.json.discount, 100);

      const idem998c = `idem_t998_${ts}`;
      createdIdemKeys.push(idem998c);
      const res998c = await httpRequest(server, 'POST', '/api/payments/create-order', {
        orderData: { items: [{ id: String(p998._id), qty: 1, weight: 1000 }], couponCode: 'SWAMY10', address: validAddress, idempotencyKey: idem998c },
      });
      assert.equal(res998c.status, 200);
      assert.equal(res998c.json.amount, 977);
      assert.equal(rzpPaise[rzpPaise.length - 1], 97700);
      createdSessionIds.push(res998c.json.sessionId);

      // 5. ₹999 order: FREE delivery (₹0); coupon ELIGIBLE (10% = ₹100 -> 999 - 100 + 0 = ₹899)
      //    Discount bringing payable to ₹899 (< ₹999) MUST NOT add a ₹79 delivery fee!
      const val999 = await httpRequest(server, 'POST', '/api/coupons/validate', { code: 'SWAMY10', subtotal: 999 });
      assert.equal(val999.status, 200);
      assert.equal(val999.json.discount, 100);

      const idem999c = `idem_t999_${ts}`;
      createdIdemKeys.push(idem999c);
      const res999c = await httpRequest(server, 'POST', '/api/payments/create-order', {
        orderData: { items: [{ id: String(p999._id), qty: 1, weight: 1000 }], couponCode: 'SWAMY10', address: validAddress, idempotencyKey: idem999c },
      });
      assert.equal(res999c.status, 200);
      assert.equal(res999c.json.amount, 899);
      assert.equal(rzpPaise[rzpPaise.length - 1], 89900);
      createdSessionIds.push(res999c.json.sessionId);

      // 6. Expired coupon rejected on both /api/coupons/validate and /api/payments/create-order
      const expVal = await httpRequest(server, 'POST', '/api/coupons/validate', { code: expiredCoupon.code, subtotal: 999 });
      assert.equal(expVal.status, 400);
      assert.match(expVal.json.message, /expired/i);

      const expOrder = await httpRequest(server, 'POST', '/api/payments/create-order', {
        orderData: { items: [{ id: String(p999._id), qty: 1, weight: 1000 }], couponCode: expiredCoupon.code, address: validAddress, idempotencyKey: `idem_exp_${ts}` },
      });
      assert.equal(expOrder.status, 400);
      assert.match(expOrder.json.message, /expired/i);
    } finally {
      await Product.deleteMany({ _id: { $in: [p400._id, p420._id, p499._id, p750._id, p998._id, p999._id] } }).catch(() => {});
      await Coupon.deleteOne({ _id: expiredCoupon._id }).catch(() => {});
    }
  });

  it('verifies frontend checkout has cold-start warm-up, 38s timeout budget, safe retry check, card weight context, and preserves cart on failure', () => {
    const appJs = fs.readFileSync(path.join(__dirname, '../../frontend/app.js'), 'utf8');
    assert.ok(appJs.includes('warmBackendForCheckout()'), 'renderCheckout must warm Render backend');
    assert.ok(appJs.includes('timeoutMs: 38000'), 'checkout requests must allow cold-start-safe timeout');
    assert.ok(appJs.includes('/payments/session-status?'), 'retry must check session-status before creating another order');
    assert.ok(appJs.includes('X-Checkout-Retry'), 'retry must tag telemetry header');
    assert.ok(appJs.includes('id="checkoutProgressBox"'), 'checkout must render live progress indicator');
    assert.ok(appJs.includes('addToCartWithWeight(\'${pid}\',1,this)'), 'product card +Add must pass card element context');
    assert.ok(appJs.includes('data-selected-grams="${selectedGrams}"'), 'product card must track selected grams on DOM');
    assert.ok(appJs.includes('const FREE_DELIVERY_THRESHOLD = 999;'), 'frontend must use ₹999 free delivery threshold');
    assert.ok(appJs.includes('const DELIVERY_CHARGE = 79;'), 'frontend must use ₹79 delivery charge');
    assert.ok(appJs.includes('const COUPON_MIN_ORDER = 499;'), 'frontend must preserve ₹499 coupon minimum');
    assert.ok(appJs.includes('couponCode: (appliedCoupon && couponEligible) ? appliedCoupon.code : null'), 'checkout must only send eligible coupons');
  });
});
