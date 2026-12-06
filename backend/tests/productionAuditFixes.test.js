const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-audit-fixes-jwt-secret';
process.env.MONGO_URI = 'mongodb://127.0.0.1:1/disabled';

const User = require('../models/User');
const Order = require('../models/Order');
const PaymentSession = require('../models/PaymentSession');
const Product = require('../models/Product');
const Category = require('../models/Category');
const Coupon = require('../models/Coupon');
const Counter = require('../models/Counter');
const { optionalAuth } = require('../middleware/auth');
const { canonicalHostRedirect, registerSeoRoutes } = require('../services/seo');
const { syncOrderToShiprocket, setShiprocketSyncForTest } = require('../services/shiprocket');
const { finalizePaidSession } = require('../services/orderFinalizer');
const productsRouter = require('../routes/products');
const appServer = require('../server');
const { invalidateCache } = require('../utils/cache');

function httpReq(server, method, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c.toString('utf8'); });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Production Audit Security, SEO, Concurrency & Caching Fixes', () => {
  const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origUserFindById = User.findById;
  const origOrderFindOne = Order.findOne;
  const origOrderCreate = Order.create;
  const origSessionFindOneAndUpdate = PaymentSession.findOneAndUpdate;
  const origSessionUpdateOne = PaymentSession.updateOne;
  const origProductFind = Product.find;
  const origProductFindOneAndUpdate = Product.findOneAndUpdate;
  const origProductCount = Product.countDocuments;
  const origCategoryFindOne = Category.findOne;
  const origCategoryFind = Category.find;
  const origCouponFindOneAndUpdate = Coupon.findOneAndUpdate;
  const origCounterFindOneAndUpdate = Counter.findOneAndUpdate;

  let testServer;
  let mainAppServer;

  before(async () => {
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });

    const app = express();
    app.use(express.json());
    app.use(canonicalHostRedirect);
    app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
    app.get('/test-optional-auth', optionalAuth, (req, res) => {
      res.json({ authenticated: Boolean(req.user), userId: req.user?.id || null });
    });
    app.use('/api/products', productsRouter);
    registerSeoRoutes(app);

    testServer = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    mainAppServer = await new Promise((resolve) => {
      const s = appServer.listen(0, '127.0.0.1', () => resolve(s));
    });
  });

  after(async () => {
    if (testServer) await new Promise((r) => testServer.close(r));
    if (mainAppServer) await new Promise((r) => mainAppServer.close(r));
    setShiprocketSyncForTest(null);
    if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
    else delete mongoose.connection.readyState;
    User.findById = origUserFindById;
    Order.findOne = origOrderFindOne;
    Order.create = origOrderCreate;
    PaymentSession.findOneAndUpdate = origSessionFindOneAndUpdate;
    PaymentSession.updateOne = origSessionUpdateOne;
    Product.find = origProductFind;
    Product.findOneAndUpdate = origProductFindOneAndUpdate;
    Product.countDocuments = origProductCount;
    Category.findOne = origCategoryFindOne;
    Category.find = origCategoryFind;
    Coupon.findOneAndUpdate = origCouponFindOneAndUpdate;
    Counter.findOneAndUpdate = origCounterFindOneAndUpdate;
  });

  it('rejects revoked JWTs (stale tokenVersion) inside optionalAuth middleware', async () => {
    const uid = new mongoose.Types.ObjectId();
    User.findById = () => ({
      lean: async () => ({ _id: uid, tokenVersion: 2 }),
    });

    const staleToken = jwt.sign({ id: String(uid), email: 'u@example.com', role: 'user', tv: 1 }, process.env.JWT_SECRET);
    const freshToken = jwt.sign({ id: String(uid), email: 'u@example.com', role: 'user', tv: 2 }, process.env.JWT_SECRET);

    const staleRes = await httpReq(testServer, 'GET', '/test-optional-auth', { Authorization: `Bearer ${staleToken}` });
    assert.equal(staleRes.status, 200);
    assert.equal(staleRes.json.authenticated, false, 'Revoked JWT with stale tokenVersion must not authenticate optionalAuth');

    const freshRes = await httpReq(testServer, 'GET', '/test-optional-auth', { Authorization: `Bearer ${freshToken}` });
    assert.equal(freshRes.status, 200);
    assert.equal(freshRes.json.authenticated, true, 'Current JWT with matching tokenVersion must authenticate optionalAuth');
  });

  it('redirects non-API paths on api.swamybakery.in to swamybakery.in and sets X-Robots-Tag: noindex on API and PaaS hosts', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const apiHtmlRes = await httpReq(testServer, 'GET', '/shop', { 'X-Forwarded-Host': 'api.swamybakery.in', 'X-Forwarded-Proto': 'https' });
      assert.equal(apiHtmlRes.status, 301, 'Non-API requests on api.swamybakery.in must 301 redirect to canonical swamybakery.in');
      assert.equal(apiHtmlRes.headers.location, 'https://swamybakery.in/shop');
      assert.equal(apiHtmlRes.headers['x-robots-tag'], 'noindex, nofollow');

      const apiHealthRes = await httpReq(testServer, 'GET', '/api/health', { 'X-Forwarded-Host': 'api.swamybakery.in', 'X-Forwarded-Proto': 'https' });
      assert.equal(apiHealthRes.status, 200, 'API routes on api.swamybakery.in must remain reachable');
      assert.equal(apiHealthRes.headers['x-robots-tag'], 'noindex, nofollow');

      const flarelaxRes = await httpReq(testServer, 'GET', '/api/health', { 'X-Forwarded-Host': 'api-e-commerce.flarelax.space', 'X-Forwarded-Proto': 'https' });
      assert.equal(flarelaxRes.status, 200);
      assert.equal(flarelaxRes.headers['x-robots-tag'], 'noindex, nofollow', 'PaaS staging/default hosts must carry noindex header');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('coalesces concurrent syncOrderToShiprocket calls for the same orderId so duplicate shipments are never created', async () => {
    let srApiCalls = 0;
    const fakeOrder = {
      orderId: 'SWM-2024-99901',
      status: 'confirmed',
      payment: { method: 'online', status: 'paid', mode: 'live' },
      subtotal: 400,
      discount: 0,
      items: [{ id: 'p1', name: 'Spicy Mixture', price: 100, qty: 4, weight: '250g' }],
      address: { firstName: 'Anitha', phone: '9876543210', email: '', line1: 'Main Rd', city: 'Neyyoor', state: 'Tamil Nadu', pincode: '629802' },
      shiprocketOrderId: null,
      shiprocketShipmentId: null,
      save: async function () { return this; },
    };

    Order.findOne = async () => fakeOrder;
    setShiprocketSyncForTest(async () => {
      srApiCalls += 1;
      await new Promise((r) => setTimeout(r, 35));
      return { order_id: 777001, shipment_id: 888001, awb_code: 'AWB123456', courier_name: 'Delhivery', status: 'Order Created' };
    });

    const [r1, r2, r3] = await Promise.all([
      syncOrderToShiprocket('SWM-2024-99901'),
      syncOrderToShiprocket('SWM-2024-99901'),
      syncOrderToShiprocket('SWM-2024-99901'),
    ]);

    assert.equal(srApiCalls, 1, 'Concurrent Shiprocket sync calls for the same orderId must coalesce into ONE API call');
    assert.equal(r1.synced, true);
    assert.equal(r2.synced, true);
    assert.equal(r3.synced, true);
  });

  it('restricts GET /api/products?includeInactive=true to authenticated admins only', async () => {
    invalidateCache('products');
    const capturedFilters = [];
    Product.find = (filter) => {
      capturedFilters.push(filter);
      return {
        sort: () => ({ skip: () => ({ limit: () => ({ lean: async () => [] }) }) }),
      };
    };
    Product.countDocuments = async () => 0;
    Category.find = () => ({
      select: () => ({ lean: async () => [] }),
      lean: async () => [],
    });

    // 1. Unauthenticated request passing includeInactive=true MUST still filter active !== false
    const pubRes = await httpReq(testServer, 'GET', '/api/products?includeInactive=true');
    assert.equal(pubRes.status, 200);
    assert.equal(JSON.stringify(capturedFilters[0]).includes('"active"'), true, 'Public callers must NOT bypass active product filter via includeInactive=true');

    // 2. Admin request passing includeInactive=true IS allowed to include inactive products
    invalidateCache('products');
    const adminId = new mongoose.Types.ObjectId();
    User.findById = () => ({ lean: async () => ({ _id: adminId, tokenVersion: 0 }) });
    const adminTok = jwt.sign({ id: String(adminId), email: 'admin@swamybakery.in', role: 'admin', tv: 0 }, process.env.JWT_SECRET);
    const adminRes = await httpReq(testServer, 'GET', '/api/products?includeInactive=true', { Authorization: `Bearer ${adminTok}` });
    assert.equal(adminRes.status, 200);
    assert.equal(JSON.stringify(capturedFilters[1]).includes('"active"'), false, 'Authenticated admin should be able to view inactive products');
  });

  it('sets immutable Cache-Control on versioned static JS/CSS while keeping HTML and sw.js uncached', async () => {
    const jsRes = await httpReq(mainAppServer, 'GET', '/app.js?v=18');
    assert.equal(jsRes.status, 200);
    assert.match(String(jsRes.headers['cache-control'] || ''), /max-age=31536000.*immutable/i, 'Versioned ?v= JS assets should be immutably cached');

    const cssRes = await httpReq(mainAppServer, 'GET', '/styles.css?v=13');
    assert.equal(cssRes.status, 200);
    assert.match(String(cssRes.headers['cache-control'] || ''), /max-age=31536000.*immutable/i, 'Versioned ?v= CSS assets should be immutably cached');

    const swRes = await httpReq(mainAppServer, 'GET', '/sw.js');
    assert.equal(swRes.status, 200);
    assert.match(String(swRes.headers['cache-control'] || ''), /no-cache|no-store/i, '/sw.js must never be immutably cached');

    const htmlRes = await httpReq(mainAppServer, 'GET', '/index.html');
    assert.equal(htmlRes.status, 200);
    assert.match(String(htmlRes.headers['cache-control'] || ''), /max-age=0/i, 'index.html must stay max-age=0');
  });

  it('title-cases all-lowercase category headings and SEO titles on SSR category pages', async () => {
    Category.findOne = () => ({
      lean: async () => ({ _id: new mongoose.Types.ObjectId(), name: 'mixture', slug: 'mixture', displayHeading: '', seoTitle: '', seoDescription: '' }),
    });
    Product.find = () => ({
      sort: () => ({ limit: () => ({ lean: async () => [] }) }),
    });

    const catRes = await httpReq(testServer, 'GET', '/category/mixture');
    assert.equal(catRes.status, 200);
    assert.match(catRes.text, /<title>Mixture Online \| Swamy Bakery Kanyakumari<\/title>/);
    assert.match(catRes.text, /<h1[^>]*>Mixture<\/h1>/);
  });

  it('enforces maxUses guard atomically when incrementing coupon uses in finalizePaidSession', async () => {
    const couponDoc = { code: 'SWAMY10', uses: 1000, maxUses: 1000 };
    let capturedCouponFilter = null;

    Order.findOne = async () => null;
    PaymentSession.findOneAndUpdate = async () => ({
      _id: new mongoose.Types.ObjectId(),
      sessionId: 'PS-COUPON-GUARD',
      razorpayOrderId: 'order_coupon_guard_1',
      items: [{ id: 'p1', name: 'Spicy Mixture', price: 100, qty: 5, weight: '250g' }],
      address: { firstName: 'Ravi', phone: '9876543210', email: '', line1: '1 St', city: 'Neyyoor', state: 'Tamil Nadu', pincode: '629802' },
      subtotal: 500,
      discount: 50,
      couponCode: 'SWAMY10',
      deliveryCharge: 79,
      total: 529,
      mode: 'test',
    });
    PaymentSession.updateOne = async () => ({ modifiedCount: 1 });
    Counter.findOneAndUpdate = async () => ({ _id: 'orderId', seq: 901 });
    Order.create = async (data) => ({
      _id: new mongoose.Types.ObjectId(),
      ...data,
      save: async function () { return this; },
    });
    Product.findOneAndUpdate = async () => null;
    Coupon.findOneAndUpdate = async (filter, update) => {
      capturedCouponFilter = filter;
      // Evaluate $expr: { $lt: ['$uses', '$maxUses'] } accurately against couponDoc
      if (filter.code === couponDoc.code && filter.$expr?.$lt && couponDoc.uses < couponDoc.maxUses) {
        couponDoc.uses += update?.$inc?.uses || 1;
        return couponDoc;
      }
      return null;
    };

    const res = await finalizePaidSession({
      razorpayOrderId: 'order_coupon_guard_1',
      razorpayPaymentId: 'pay_coupon_guard_1',
      verifiedAmountPaise: 52900,
      verifiedCurrency: 'INR',
    });

    assert.equal(res.order.couponCode, 'SWAMY10');
    assert.ok(capturedCouponFilter.$expr?.$lt, 'Coupon increment query must include atomic $expr $lt maxUses guard');
    assert.equal(couponDoc.uses, 1000, 'Coupon uses must never exceed maxUses');
  });
});
