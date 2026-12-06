const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-optional-email-jwt-secret';
process.env.RAZORPAY_MODE = 'test';
process.env.RAZORPAY_TEST_KEY_ID = 'rzp_test_optionalemail1';
process.env.RAZORPAY_TEST_KEY_SECRET = 'rzp_test_optional_secret_key';

const emailService = require('../services/emailService');
const { setRazorpayClientForTest } = require('../services/razorpay');
const { buildShiprocketPayload } = require('../services/shiprocket');
const User = require('../models/User');
const Order = require('../models/Order');
const PaymentSession = require('../models/PaymentSession');
const Product = require('../models/Product');
const Coupon = require('../models/Coupon');
const Counter = require('../models/Counter');
const paymentsRouter = require('../routes/payments');
const orderRouter = require('../routes/orders');
const userRouter = require('../routes/users');

function httpReq(server, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers: reqHeaders }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, body: json, text: raw });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function flushAsync(ms = 50) {
  return new Promise((r) => setTimeout(r, ms));
}

function signRazorpayPayment(orderId, paymentId, secret) {
  return crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
}

// ── Minimal Frontend DOM + Browser Sandbox Loader (runs REAL app.js / admin.js) ──
function createFrontendAppHarness() {
  const elements = new Map();
  const toasts = [];
  const razorpayCalls = [];
  const fetchCalls = [];
  const storage = new Map();

  function makeEl(id, initialValue = '') {
    const el = {
      id,
      value: initialValue,
      checked: false,
      disabled: false,
      innerHTML: '',
      textContent: '',
      style: {},
      dataset: {},
      focused: false,
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        contains(c) { return this._set.has(c); },
        toggle(c, force) { force === undefined ? (this._set.has(c) ? this._set.delete(c) : this._set.add(c)) : (force ? this._set.add(c) : this._set.delete(c)); },
      },
      focus() { this.focused = true; },
      scrollIntoView() {},
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getAttribute() { return null; },
      setAttribute() {},
    };
    elements.set(id, el);
    return el;
  }

  ['checkoutLayout', 'placeOrderBtn', 'checkoutProgressBox', 'checkoutErrorBox', 'toast', 'orderSuccessBody', 'successOrderId', 'cartBadge', 'cartCount', 'loginModal', 'loginRequiredModal', 'locationModal', 'productModal', 'notifyOnboardModal'].forEach(id => makeEl(id));

  const documentStub = {
    getElementById(id) {
      return elements.get(id) || null;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    createElement(tag) { return makeEl(`__tmp_${tag}_${Math.random()}`); },
    body: { classList: { add() {}, remove() {}, toggle() {} }, appendChild() {} },
    documentElement: { style: {} },
    title: 'Swamy Bakery',
  };

  function FakeRazorpay(options) {
    this.options = options;
    this.handlers = {};
    this.on = (evt, fn) => { this.handlers[evt] = fn; };
    this.open = () => { razorpayCalls.push(options); };
  }

  const sandbox = {
    console,
    Math,
    Date,
    JSON,
    URL,
    URLSearchParams,
    RegExp,
    Error,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    parseInt,
    parseFloat,
    isNaN,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: (fn) => { return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => fn(),
    document: documentStub,
    navigator: { onLine: true, userAgent: 'Mozilla/5.0' },
    location: { origin: 'https://swamybakery.in', hostname: 'swamybakery.in', pathname: '/', hash: '#checkout', search: '' },
    history: { pushState() {}, replaceState() {} },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    Razorpay: FakeRazorpay,
    DOMPurify: { sanitize: (v) => String(v ?? '') },
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      const body = init?.body ? JSON.parse(init.body) : {};
      if (String(url).includes('/payments/create-order')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            sessionId: 'PS-FRONTEND-1',
            razorpayOrderId: 'order_frontend_1',
            amount: 229,
            razorpayKeyId: 'rzp_test_optionalemail1',
            razorpayMode: 'test',
            echoAddress: body?.orderData?.address,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.scrollTo = () => {};
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  sandbox.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  sandbox.innerWidth = 1280;
  sandbox.AbortController = AbortController;
  sandbox.crypto = crypto.webcrypto;

  const appSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/app.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(appSrc, sandbox, { filename: 'frontend/app.js' });

  // Override toast collector & seed a sample product + cart item
  vm.runInContext(`
    showToast = (msg) => { __toasts.push(String(msg)); };
    warmBackendForCheckout = () => {};
    checkCheckoutPincodeServiceability = () => {};
    products = [{ id: '507f1f77bcf86cd799439011', _id: '507f1f77bcf86cd799439011', name: 'Nendran Banana Chips', price: 150, pricePerKg: 600, weight: 250, stock: 20, active: true, image: '/assets/products/banana-chips.jpg' }];
    cart = [{ id: '507f1f77bcf86cd799439011', qty: 1, weight: 250, price: 150 }];
    authUser = null;
    authToken = null;
  `, Object.assign(sandbox, { __toasts: toasts }));

  return {
    sandbox,
    elements,
    makeEl,
    toasts,
    razorpayCalls,
    fetchCalls,
    reset() {
      toasts.length = 0;
      razorpayCalls.length = 0;
      fetchCalls.length = 0;
      storage.clear();
      vm.runInContext('_checkoutInFlight = false; authUser = null; authToken = null;', sandbox);
    },
  };
}

function createAdminHarness() {
  const elements = new Map();
  const toasts = [];
  function makeEl(id) {
    const el = {
      id,
      value: '',
      innerHTML: '',
      textContent: '',
      style: {},
      classList: { add() {}, remove() {}, contains: () => false },
      addEventListener() {},
    };
    elements.set(id, el);
    return el;
  }
  ['orderCount', 'ordersTable', 'orderModalTitle', 'orderModalBody', 'orderModal', 'customerCount', 'customersTable', 'toast'].forEach(makeEl);

  const sandbox = {
    console,
    Math,
    Date,
    JSON,
    RegExp,
    Error,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    encodeURIComponent,
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    navigator: { userAgent: 'Mozilla/5.0' },
    location: { origin: 'https://swamybakery.in', hostname: 'swamybakery.in', pathname: '/admin/', hash: '#orders' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};

  const adminSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/admin.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(adminSrc, sandbox, { filename: 'frontend/admin.js' });
  vm.runInContext(`toast = (msg) => { __toasts.push(String(msg)); };`, Object.assign(sandbox, { __toasts: toasts }));

  return { sandbox, elements, toasts };
}

describe('Optional Email Checkout (Backend, Razorpay, Shiprocket, Email, Frontend & Admin)', () => {
  const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origModels = {};
  let server;
  let rzpCreateCalls = [];
  let sentEmails = [];
  let memProducts = new Map();
  let memSessions = new Map();
  let memOrders = new Map();
  let memUsers = new Map();
  let orderCounterSeq = 500;
  let origShiprocketEmail;

  const SAMPLE_PRODUCT_ID = '507f1f77bcf86cd799439011';

  before(async () => {
    origShiprocketEmail = process.env.SHIPROCKET_EMAIL;

    // Save originals so we restore cleanly in after()
    for (const [name, Model] of [
      ['Product', Product],
      ['Coupon', Coupon],
      ['PaymentSession', PaymentSession],
      ['Order', Order],
      ['Counter', Counter],
      ['User', User],
    ]) {
      origModels[name] = {
        find: Model.find,
        findOne: Model.findOne,
        findById: Model.findById,
        findOneAndUpdate: Model.findOneAndUpdate,
        findByIdAndUpdate: Model.findByIdAndUpdate,
        create: Model.create,
        updateOne: Model.updateOne,
      };
    }

    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });

    // In-memory Product stubs
    Product.find = (q) => {
      const ids = q?._id?.$in ? q._id.$in.map(String) : Array.from(memProducts.keys());
      const rows = ids.map(id => memProducts.get(id)).filter(Boolean);
      return {
        select: () => ({ lean: async () => rows }),
        lean: async () => rows,
      };
    };
    Product.findOneAndUpdate = async (filter, update) => {
      const prod = memProducts.get(String(filter._id));
      if (!prod) return null;
      if (update?.$inc?.stock) prod.stock += update.$inc.stock;
      return prod;
    };

    Coupon.findOne = () => ({ lean: async () => null });
    Coupon.findOneAndUpdate = async () => null;

    // In-memory Counter stub
    Counter.findOneAndUpdate = async () => ({ _id: 'orderId', seq: ++orderCounterSeq });

    // In-memory PaymentSession stubs
    const matchSession = (s, q = {}) => {
      if (q._id && String(s._id) !== String(q._id)) return false;
      if (q.sessionId && s.sessionId !== q.sessionId) return false;
      if (q.idempotencyKey && s.idempotencyKey !== q.idempotencyKey) return false;
      if (q.razorpayOrderId && s.razorpayOrderId !== q.razorpayOrderId) return false;
      if (q.status && typeof q.status === 'string' && s.status !== q.status) return false;
      if (q.status?.$in && !q.status.$in.includes(s.status)) return false;
      if (q.orderId === null && s.orderId !== null) return false;
      return true;
    };
    PaymentSession.find = () => {
      const arr = Array.from(memSessions.values());
      return {
        sort: () => ({ limit: () => ({ lean: async () => arr }), lean: async () => arr }),
        lean: async () => arr,
      };
    };
    PaymentSession.findOne = (q) => {
      const found = Array.from(memSessions.values()).find(s => matchSession(s, q)) || null;
      const p = Promise.resolve(found);
      p.lean = async () => found;
      return p;
    };
    PaymentSession.create = async (data) => {
      const doc = {
        _id: new mongoose.Types.ObjectId(),
        status: 'created',
        razorpayStatus: 'created',
        reconciliationStatus: 'pending',
        orderId: null,
        razorpayPaymentId: null,
        createdAt: new Date(),
        ...data,
      };
      memSessions.set(doc.sessionId, doc);
      return doc;
    };
    PaymentSession.findOneAndUpdate = async (filter, update) => {
      const found = Array.from(memSessions.values()).find(s => matchSession(s, filter));
      if (!found) return null;
      if (update?.$set) Object.assign(found, update.$set);
      return found;
    };
    PaymentSession.updateOne = async (filter, update) => {
      const found = Array.from(memSessions.values()).find(s => matchSession(s, filter));
      if (found && update?.$set) Object.assign(found, update.$set);
      return { modifiedCount: found ? 1 : 0 };
    };

    // In-memory Order stubs
    const matchOrder = (o, q = {}) => {
      if (q.orderId && o.orderId !== q.orderId) return false;
      if (q['payment.razorpay_order_id'] && o.payment?.razorpay_order_id !== q['payment.razorpay_order_id']) return false;
      if (q['payment.razorpay_payment_id'] && o.payment?.razorpay_payment_id !== q['payment.razorpay_payment_id']) return false;
      if (q.$or) {
        return q.$or.some(sub => matchOrder(o, sub));
      }
      if (q.notifiedStatuses?.$ne && (o.notifiedStatuses || []).includes(q.notifiedStatuses.$ne)) return false;
      return true;
    };
    Order.findOne = (q) => {
      const found = Array.from(memOrders.values()).find(o => matchOrder(o, q)) || null;
      const p = Promise.resolve(found);
      p.lean = async () => found;
      return p;
    };
    Order.create = async (data) => {
      const doc = {
        _id: new mongoose.Types.ObjectId(),
        notifiedStatuses: [],
        createdAt: new Date(),
        ...data,
        save: async function () { memOrders.set(this.orderId, this); return this; },
        markModified() {},
      };
      memOrders.set(doc.orderId, doc);
      return doc;
    };
    Order.findOneAndUpdate = async (filter, update) => {
      const found = Array.from(memOrders.values()).find(o => matchOrder(o, filter));
      if (!found) return null;
      if (update?.$addToSet?.notifiedStatuses) {
        found.notifiedStatuses = found.notifiedStatuses || [];
        if (!found.notifiedStatuses.includes(update.$addToSet.notifiedStatuses)) {
          found.notifiedStatuses.push(update.$addToSet.notifiedStatuses);
        }
      }
      if (update?.$set) Object.assign(found, update.$set);
      return found;
    };
    Order.updateOne = async (filter, update) => {
      const found = Array.from(memOrders.values()).find(o => matchOrder(o, filter));
      if (found && update?.$pull?.notifiedStatuses) {
        found.notifiedStatuses = (found.notifiedStatuses || []).filter(m => m !== update.$pull.notifiedStatuses);
      }
      return { modifiedCount: found ? 1 : 0 };
    };

    // In-memory User stubs
    User.findOne = (q) => {
      const found = Array.from(memUsers.values()).find(u =>
        (q?.email && u.email === String(q.email).toLowerCase()) ||
        (q?._id && String(u._id) === String(q._id))
      ) || null;
      const p = Promise.resolve(found);
      p.lean = async () => found;
      return p;
    };
    User.findById = (id) => {
      const found = Array.from(memUsers.values()).find(u => String(u._id) === String(id)) || null;
      return {
        select: () => ({ lean: async () => found }),
        lean: async () => found,
        then: (res, rej) => Promise.resolve(found).then(res, rej),
      };
    };

    // Mock Razorpay SDK
    setRazorpayClientForTest({
      orders: {
        create: async (opts) => {
          rzpCreateCalls.push(opts);
          return { id: `order_optemail_${rzpCreateCalls.length}`, amount: opts.amount, currency: opts.currency };
        },
      },
      payments: {
        fetch: async (pid) => ({ id: pid, status: 'captured', currency: 'INR', amount: 22900 }),
      },
    });

    // Capture all emails via test transport
    emailService.setEmailTransportForTest(async (msg) => {
      sentEmails.push(msg);
      return { sent: true, messageId: `<test-${sentEmails.length}@swamybakery.local>` };
    });

    const app = express();
    app.use(express.json());
    app.use('/api/payments', paymentsRouter);
    app.use('/api/orders', orderRouter);
    app.use('/api/users', userRouter);
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    setRazorpayClientForTest(null);
    emailService.setEmailTransportForTest(null);
    if (origShiprocketEmail === undefined) delete process.env.SHIPROCKET_EMAIL;
    else process.env.SHIPROCKET_EMAIL = origShiprocketEmail;

    if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
    else delete mongoose.connection.readyState;

    for (const [name, Model] of [
      ['Product', Product],
      ['Coupon', Coupon],
      ['PaymentSession', PaymentSession],
      ['Order', Order],
      ['Counter', Counter],
      ['User', User],
    ]) {
      Object.assign(Model, origModels[name]);
    }
  });

  beforeEach(() => {
    rzpCreateCalls = [];
    sentEmails = [];
    memSessions.clear();
    memOrders.clear();
    memUsers.clear();
    memProducts.clear();
    memProducts.set(SAMPLE_PRODUCT_ID, {
      _id: SAMPLE_PRODUCT_ID,
      name: 'Nendran Banana Chips',
      price: 150,
      pricePerKg: 600,
      stock: 25,
      active: true,
      image: '/assets/products/banana-chips.jpg',
    });
  });

  it('allows backend checkout with valid email, empty email, whitespace email, null email, and missing email property', async () => {
    const baseItems = [{ id: SAMPLE_PRODUCT_ID, qty: 1, weight: 250 }];
    const baseAddr = { firstName: 'Karthick', lastName: 'T', phone: '9876543210', line1: '12 Main Rd', city: 'Neyyoor', state: 'Tamil Nadu', pincode: '629802' };

    // 1. Valid email
    const withValidEmail = await httpReq(server, 'POST', '/api/payments/create-order', {
      orderData: { items: baseItems, address: { ...baseAddr, email: '  customer@example.com  ' } },
    });
    assert.equal(withValidEmail.status, 200, `Expected 200 for valid email, got ${withValidEmail.status}: ${withValidEmail.text}`);
    assert.equal(withValidEmail.body.success, true);
    assert.equal(memSessions.get(withValidEmail.body.sessionId).address.email, 'customer@example.com');
    assert.equal(withValidEmail.body.amount, 229); // ₹150 + ₹79 delivery preserved

    // 2. Completely empty email string
    const withEmptyEmail = await httpReq(server, 'POST', '/api/payments/create-order', {
      orderData: { items: baseItems, address: { ...baseAddr, email: '' } },
    });
    assert.equal(withEmptyEmail.status, 200, `Expected 200 for empty email, got ${withEmptyEmail.status}: ${withEmptyEmail.text}`);
    assert.equal(withEmptyEmail.body.success, true);
    assert.equal(memSessions.get(withEmptyEmail.body.sessionId).address.email, '');

    // 3. Whitespace-only email string
    const withSpacesEmail = await httpReq(server, 'POST', '/api/payments/create-order', {
      orderData: { items: baseItems, address: { ...baseAddr, email: '   ' } },
    });
    assert.equal(withSpacesEmail.status, 200, `Expected 200 for whitespace email, got ${withSpacesEmail.status}: ${withSpacesEmail.text}`);
    assert.equal(memSessions.get(withSpacesEmail.body.sessionId).address.email, '');

    // 4. Missing email property altogether
    const withMissingEmail = await httpReq(server, 'POST', '/api/payments/create-order', {
      orderData: { items: baseItems, address: { ...baseAddr } },
    });
    assert.equal(withMissingEmail.status, 200, `Expected 200 for missing email property, got ${withMissingEmail.status}: ${withMissingEmail.text}`);
    assert.equal(memSessions.get(withMissingEmail.body.sessionId).address.email, '');

    // 5. Explicit null email
    const withNullEmail = await httpReq(server, 'POST', '/api/payments/create-order', {
      orderData: { items: baseItems, address: { ...baseAddr, email: null } },
    });
    assert.equal(withNullEmail.status, 200, `Expected 200 for null email, got ${withNullEmail.status}: ${withNullEmail.text}`);
    assert.equal(memSessions.get(withNullEmail.body.sessionId).address.email, '');
  });

  it('rejects invalid email formats when email is provided and keeps phone number strictly mandatory', async () => {
    const items = [{ id: SAMPLE_PRODUCT_ID, qty: 1, weight: 250 }];
    const baseAddr = { firstName: 'Karthick', phone: '9876543210', line1: '12 Main Rd', city: 'Neyyoor', state: 'Tamil Nadu', pincode: '629802' };

    for (const badEmail of ['not-an-email', 'user@', '@domain.com', 'user@domain', 'bad email@test.com', { $gt: '' }]) {
      const res = await httpReq(server, 'POST', '/api/payments/create-order', {
        orderData: { items, address: { ...baseAddr, email: badEmail } },
      });
      assert.equal(res.status, 400, `Expected 400 for invalid email ${JSON.stringify(badEmail)}, got ${res.status}`);
    }

    // Phone remains strictly mandatory even when email is valid or empty
    for (const badPhone of ['', '12345', undefined, null]) {
      const res = await httpReq(server, 'POST', '/api/payments/create-order', {
        orderData: { items, address: { ...baseAddr, phone: badPhone, email: '' } },
      });
      assert.equal(res.status, 400, `Expected 400 for missing/invalid phone ${JSON.stringify(badPhone)}, got ${res.status}`);
    }
  });

  it('completes full payment verification, order creation, Shiprocket payload generation, and skips confirmation email cleanly without email', async () => {
    const items = [{ id: SAMPLE_PRODUCT_ID, qty: 1, weight: 250 }];
    const addrNoEmail = { firstName: 'Anitha', lastName: 'R', phone: '9876543210', line1: '5 Market St', city: 'Kanyakumari', state: 'Tamil Nadu', pincode: '629802' };

    // 1. Create payment session without email property
    const createRes = await httpReq(server, 'POST', '/api/payments/create-order', {
      orderData: { items, address: addrNoEmail },
    });
    assert.equal(createRes.status, 200);
    const { sessionId, razorpayOrderId } = createRes.body;

    // 2. Verify Razorpay HMAC signature & finalize order via POST /api/orders
    const paymentId = 'pay_noemail_001';
    const sig = signRazorpayPayment(razorpayOrderId, paymentId, process.env.RAZORPAY_TEST_KEY_SECRET);
    const verifyRes = await httpReq(server, 'POST', '/api/orders', {
      sessionId,
      payment: {
        method: 'online',
        razorpay_order_id: razorpayOrderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: sig,
      },
    });
    assert.equal(verifyRes.status, 200, `Order finalization failed: ${verifyRes.text}`);
    assert.equal(verifyRes.body.success, true);
    const createdOrder = verifyRes.body.order;
    assert.equal(createdOrder.status, 'confirmed');
    assert.equal(createdOrder.payment.status, 'paid');
    assert.equal(createdOrder.address.email, '');

    await flushAsync();
    assert.equal(sentEmails.length, 0, 'No order confirmation email should be sent when no email address is provided');

    // 3. Shiprocket payload builds cleanly with a valid fallback billing_email even when SHIPROCKET_EMAIL is unset
    process.env.SHIPROCKET_EMAIL = 'shipping@swamybakery.in';
    const srPayloadWithEnv = buildShiprocketPayload(createdOrder, 'Primary');
    assert.equal(srPayloadWithEnv.billing_email, 'shipping@swamybakery.in');
    assert.equal(srPayloadWithEnv.billing_phone, '9876543210');

    delete process.env.SHIPROCKET_EMAIL;
    const srPayloadNoEnv = buildShiprocketPayload(createdOrder, 'Primary');
    assert.match(srPayloadNoEnv.billing_email, /^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Shiprocket billing_email must always be a valid email fallback');

    // 4. IDOR protection on GET /api/orders/:orderId blocks empty email bypass and allows matching phone
    const bypassAttempt = await httpReq(server, 'GET', `/api/orders/${createdOrder.orderId}?email=`);
    assert.equal(bypassAttempt.status, 403, 'Empty email query must NOT bypass order IDOR protection');
    const phoneLookup = await httpReq(server, 'GET', `/api/orders/${createdOrder.orderId}?phone=9876543210`);
    assert.equal(phoneLookup.status, 200);
    assert.equal(phoneLookup.body.order.orderId, createdOrder.orderId);

    // 5. Logged-in user who leaves checkout email blank should NOT silently receive order confirmation email
    const loggedInUser = { _id: new mongoose.Types.ObjectId(), name: 'Suresh', email: 'suresh.account@example.com', phone: '9876543211', role: 'user', tokenVersion: 0 };
    memUsers.set(loggedInUser.email, loggedInUser);
    const userToken = jwt.sign({ id: String(loggedInUser._id), email: loggedInUser.email, role: 'user', tv: 0 }, process.env.JWT_SECRET);

    const createLoggedInBlank = await httpReq(server, 'POST', '/api/payments/create-order', {
      orderData: { items, address: { ...addrNoEmail, email: '' } },
    }, { Authorization: `Bearer ${userToken}` });
    assert.equal(createLoggedInBlank.status, 200);
    const rzpOrd2 = createLoggedInBlank.body.razorpayOrderId;
    const payId2 = 'pay_noemail_002';
    const verifyRes2 = await httpReq(server, 'POST', '/api/orders', {
      sessionId: createLoggedInBlank.body.sessionId,
      payment: {
        method: 'online',
        razorpay_order_id: rzpOrd2,
        razorpay_payment_id: payId2,
        razorpay_signature: signRazorpayPayment(rzpOrd2, payId2, process.env.RAZORPAY_TEST_KEY_SECRET),
      },
    }, { Authorization: `Bearer ${userToken}` });
    assert.equal(verifyRes2.status, 200);
    await flushAsync();
    assert.equal(sentEmails.length, 0, 'Order with explicitly empty checkout email must not send confirmation email');

    // 6. Order WITH valid email DOES send confirmation email normally
    const createWithEmail = await httpReq(server, 'POST', '/api/payments/create-order', {
      orderData: { items, address: { ...addrNoEmail, email: 'buyer@example.com' } },
    });
    assert.equal(createWithEmail.status, 200);
    const rzpOrd3 = createWithEmail.body.razorpayOrderId;
    const payId3 = 'pay_withemail_003';
    const verifyRes3 = await httpReq(server, 'POST', '/api/orders', {
      sessionId: createWithEmail.body.sessionId,
      payment: {
        method: 'online',
        razorpay_order_id: rzpOrd3,
        razorpay_payment_id: payId3,
        razorpay_signature: signRazorpayPayment(rzpOrd3, payId3, process.env.RAZORPAY_TEST_KEY_SECRET),
      },
    });
    assert.equal(verifyRes3.status, 200);
    await flushAsync();
    assert.equal(sentEmails.length, 1, 'Order with valid checkout email must send confirmation email');
    assert.equal(sentEmails[0].to, 'buyer@example.com');

    // 7. Admin reconciliation summary handles sessions without email cleanly
    const adminUser = { _id: new mongoose.Types.ObjectId(), name: 'Admin', email: 'admin@swamybakery.in', role: 'admin', tokenVersion: 0 };
    memUsers.set(adminUser.email, adminUser);
    const adminToken = jwt.sign({ id: String(adminUser._id), email: adminUser.email, role: 'admin', tv: 0 }, process.env.JWT_SECRET);
    const recRes = await httpReq(server, 'GET', '/api/payments/reconciliation/summary?q=Anitha', null, { Authorization: `Bearer ${adminToken}` });
    assert.equal(recRes.status, 200);
    assert.ok(recRes.body.transactions.some(tx => tx.orderId === createdOrder.orderId && tx.customerEmail === ''));
  });

  it('keeps OTP password reset, login, and registration email requirements intact', async () => {
    const fpEmpty = await httpReq(server, 'POST', '/api/users/forgot-password', { email: '' });
    assert.equal(fpEmpty.status, 400);

    const regEmpty = await httpReq(server, 'POST', '/api/users/register', { name: 'NoEmail', email: '', phone: '9876543210', password: 'StrongPassword#1' });
    assert.equal(regEmpty.status, 400);

    const loginEmpty = await httpReq(server, 'POST', '/api/users/login', { email: '', password: 'StrongPassword#1' });
    assert.equal(loginEmpty.status, 400);
  });

  it('updates frontend checkout UI label, validation, Razorpay prefill, and order display for optional email', async () => {
    const h = createFrontendAppHarness();

    // 1. renderCheckout() removes mandatory (*) from Email label and keeps Phone *
    vm.runInContext('renderCheckout()', h.sandbox);
    const html = h.elements.get('checkoutLayout').innerHTML;
    assert.doesNotMatch(html, /<label[^>]*>\s*Email[^<]*\*[^<]*<\/label>/i, 'Email label must NOT contain mandatory (*) indicator');
    assert.match(html, /<label[^>]*>Phone \*<\/label>/i, 'Phone label must remain mandatory (*)');
    assert.doesNotMatch(html, /<input[^>]*id="ch-email"[^>]*\brequired\b/i, 'ch-email input must not have HTML required attribute');

    // Helper to wire checkout inputs
    const setCheckoutInputs = ({ firstName = 'Ramu', lastName = 'S', phone = '9876543210', email = '', line1 = '12 Main St', line2 = '', city = 'Neyyoor', pincode = '629802', state = 'Tamil Nadu' } = {}) => {
      h.makeEl('ch-fname', firstName);
      h.makeEl('ch-lname', lastName);
      h.makeEl('ch-phone', phone);
      h.makeEl('ch-email', email);
      h.makeEl('ch-addr1', line1);
      h.makeEl('ch-addr2', line2);
      h.makeEl('ch-city', city);
      h.makeEl('ch-pin', pincode);
      h.makeEl('ch-state', state);
      const saveChk = h.makeEl('ch-save-addr', '');
      saveChk.checked = false;
    };

    // 2. Empty email succeeds and opens Razorpay WITHOUT passing empty email in prefill
    h.reset();
    setCheckoutInputs({ email: '' });
    await vm.runInContext('placeOrder()', h.sandbox);
    assert.equal(h.toasts.length, 0, `Unexpected validation toast on empty email: ${h.toasts.join('; ')}`);
    assert.equal(h.razorpayCalls.length, 1, 'Razorpay Checkout should open when email is empty');
    assert.equal(h.razorpayCalls[0].prefill.contact, '9876543210');
    assert.equal('email' in h.razorpayCalls[0].prefill, false, 'Empty email must be omitted from Razorpay prefill');

    // 3. Valid email succeeds and passes email in Razorpay prefill
    h.reset();
    setCheckoutInputs({ email: 'ramu@example.com' });
    await vm.runInContext('placeOrder()', h.sandbox);
    assert.equal(h.razorpayCalls.length, 1);
    assert.equal(h.razorpayCalls[0].prefill.email, 'ramu@example.com');

    // 4. Invalid email is blocked with validation toast and focuses ch-email
    h.reset();
    setCheckoutInputs({ email: 'invalid-email' });
    await vm.runInContext('placeOrder()', h.sandbox);
    assert.equal(h.razorpayCalls.length, 0, 'Invalid email must block checkout');
    assert.ok(h.toasts.some(t => /valid email/i.test(t)), `Expected invalid email toast, got: ${h.toasts.join('; ')}`);
    assert.equal(h.elements.get('ch-email').focused, true);

    // 5. Missing phone is still blocked
    h.reset();
    setCheckoutInputs({ phone: '', email: '' });
    await vm.runInContext('placeOrder()', h.sandbox);
    assert.equal(h.razorpayCalls.length, 0, 'Missing phone must still block checkout');
    assert.ok(h.toasts.some(t => /phone/i.test(t)));

    // 6. Customer order detail & order success views render cleanly with no email
    const orderWithoutEmail = {
      orderId: 'SWM-2024-00999',
      status: 'confirmed',
      total: 229,
      deliveryCharge: 79,
      payment: { method: 'online', status: 'paid' },
      items: [{ name: 'Nendran Banana Chips', weight: '250g', qty: 1, price: 150 }],
      address: { firstName: 'Ramu', lastName: 'S', phone: '9876543210', email: '', line1: '12 Main St', city: 'Neyyoor', state: 'Tamil Nadu', pincode: '629802' },
    };
    const detailHtml = vm.runInContext(`renderOrderDetailHTML(${JSON.stringify(orderWithoutEmail)})`, h.sandbox);
    assert.match(detailHtml, /9876543210/);
    assert.doesNotMatch(detailHtml, /\bundefined\b|\bnull\b/i);

    vm.runInContext(`renderOrderSuccess(${JSON.stringify(orderWithoutEmail)})`, h.sandbox);
    const successHtml = h.elements.get('orderSuccessBody').innerHTML;
    assert.match(successHtml, /9876543210/);
    assert.doesNotMatch(successHtml, /\bundefined\b|\bnull\b/i);
  });

  it('displays orders and customers cleanly in admin panel when email is unavailable', () => {
    const a = createAdminHarness();
    const orderNoEmail = {
      orderId: 'SWM-2024-00999',
      status: 'confirmed',
      total: 229,
      subtotal: 150,
      deliveryCharge: 79,
      createdAt: new Date().toISOString(),
      payment: { method: 'online', status: 'paid', razorpay_payment_id: 'pay_123', razorpay_order_id: 'order_123' },
      items: [{ name: 'Nendran Banana Chips', weight: '250g', qty: 1, price: 150 }],
      address: { firstName: 'Ramu', lastName: 'S', phone: '9876543210', email: '', line1: '12 Main St', city: 'Neyyoor', state: 'Tamil Nadu', pincode: '629802' },
      guestInfo: { name: 'Ramu S', phone: '9876543210', email: null },
    };

    vm.runInContext(`
      allOrders = [${JSON.stringify(orderNoEmail)}];
      renderOrders(allOrders);
      viewOrder('SWM-2024-00999');
    `, a.sandbox);

    const modalHtml = a.elements.get('orderModalBody').innerHTML;
    assert.match(modalHtml, /Ramu S/);
    assert.match(modalHtml, /9876543210/);
    assert.match(modalHtml, /Not provided/i, 'Admin order modal should clearly display "Not provided" when customer email is unavailable');
    assert.doesNotMatch(modalHtml, /\bundefined\b|\bnull\b/i);

    // Customers table + searchCustomers must not throw if a customer record lacks email
    vm.runInContext(`
      allCustomers = [
        { name: 'NoEmail Guest', email: null, phone: '9876543210', orders: 1, createdAt: new Date().toISOString() },
        { name: 'HasEmail User', email: 'user@example.com', phone: '9876543211', orders: 2, createdAt: new Date().toISOString() }
      ];
      renderCustomers(allCustomers);
      searchCustomers('noemail');
    `, a.sandbox);

    const custHtml = a.elements.get('customersTable').innerHTML;
    assert.match(custHtml, /NoEmail Guest/);
    assert.doesNotMatch(custHtml, /\bundefined\b|\bnull\b/i);
  });
});
