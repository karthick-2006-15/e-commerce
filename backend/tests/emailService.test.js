const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-smtp-jwt-secret-key';
process.env.SHIPROCKET_WEBHOOK_TOKEN = 'sr-email-test-token';
process.env.RAZORPAY_MODE = 'test';

const emailService = require('../services/emailService');
const emailCompat = require('../services/email');
const User = require('../models/User');
const Order = require('../models/Order');
const PaymentSession = require('../models/PaymentSession');
const Product = require('../models/Product');
const Coupon = require('../models/Coupon');
const Counter = require('../models/Counter');
const { finalizePaidSession } = require('../services/orderFinalizer');
const { setRazorpayClientForTest } = require('../services/razorpay');
const userRouter = require('../routes/users');
const orderRouter = require('../routes/orders');
const shiprocketRouter = require('../routes/shiprocket');
const adminMobileRouter = require('../routes/adminMobile');

// ── Minimal RFC 5321 Loopback Mock SMTP Server (127.0.0.1 only) ──
function createMockSmtpServer({ rejectAuth = false, stallOnConnect = false } = {}) {
  const received = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    if (stallOnConnect) {
      // Intentionally send nothing to simulate SMTP timeout
      return;
    }
    let mode = 'COMMAND';
    let buffer = '';
    let currentMsg = { mailFrom: '', rcptTo: [], rawData: '' };
    let authStep = null;

    socket.write('220 mock.swamybakery.local ESMTP Ready\r\n');

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (mode === 'DATA') {
        const endIdx = buffer.indexOf('\r\n.\r\n');
        if (endIdx !== -1) {
          currentMsg.rawData += buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          received.push({ ...currentMsg });
          currentMsg = { mailFrom: '', rcptTo: [], rawData: '' };
          mode = 'COMMAND';
          socket.write('250 2.0.0 OK queued\r\n');
        } else {
          return;
        }
      }

      while (mode === 'COMMAND' && buffer.includes('\r\n')) {
        const idx = buffer.indexOf('\r\n');
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const upper = line.toUpperCase();

        if (authStep === 'USER') {
          authStep = 'PASS';
          socket.write('334 UGFzc3dvcmQ6\r\n');
          continue;
        }
        if (authStep === 'PASS') {
          authStep = null;
          if (rejectAuth) {
            socket.write(`535 5.7.8 Username and Password not accepted (${line})\r\n`);
          } else {
            socket.write('235 2.7.0 Authentication succeeded\r\n');
          }
          continue;
        }

        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-mock.swamybakery.local\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          if (rejectAuth) {
            socket.write(`535 5.7.8 Username and Password not accepted (${line})\r\n`);
          } else {
            socket.write('235 2.7.0 Authentication succeeded\r\n');
          }
        } else if (upper.startsWith('AUTH LOGIN')) {
          authStep = 'USER';
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          currentMsg.mailFrom = line.slice(10).trim();
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          currentMsg.rcptTo.push(line.slice(8).trim());
          socket.write('250 2.1.5 OK\r\n');
        } else if (upper === 'DATA') {
          mode = 'DATA';
          socket.write('354 Start mail input; end with <CRLF>.<CRLF>\r\n');
          if (buffer.includes('\r\n.\r\n')) {
            const endIdx = buffer.indexOf('\r\n.\r\n');
            currentMsg.rawData += buffer.slice(0, endIdx);
            buffer = buffer.slice(endIdx + 5);
            received.push({ ...currentMsg });
            currentMsg = { mailFrom: '', rcptTo: [], rawData: '' };
            mode = 'COMMAND';
            socket.write('250 2.0.0 OK queued\r\n');
          }
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else if (upper === 'NOOP' || upper === 'RSET') {
          socket.write('250 2.0.0 OK\r\n');
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });

  return {
    server,
    received,
    start: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    stop: () => new Promise((resolve) => {
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      sockets.clear();
      server.close(resolve);
    }),
  };
}

function httpReq(server, method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: reqHeaders }, (res) => {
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

function flushAsync(ms = 40) {
  return new Promise((r) => setTimeout(r, ms));
}

describe('Production SMTP Email Service (Nodemailer, OTP Reset, Order Notifications & Resilience)', () => {
  const savedEnv = {};
  const SMTP_ENV_KEYS = [
    'BREVO_API_KEY', 'BREVO_TIMEOUT_MS', 'ALLOW_LIVE_EMAIL_IN_TEST',
    'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASSWORD',
    'EMAIL_FROM', 'SMTP_CONNECTION_TIMEOUT_MS', 'SMTP_GREETING_TIMEOUT_MS',
    'SMTP_SOCKET_TIMEOUT_MS', 'ALLOW_LIVE_SMTP_IN_TEST',
  ];

  // In-memory stores (zero MongoDB Atlas reads or writes!)
  const memUsers = new Map();
  const memOrders = new Map();
  const memSessions = new Map();
  const memProducts = new Map();
  let memOrderSeq = 500;

  const originals = {};
  let readyStateDescriptor;
  let testServer;

  function makeLeanWrap(doc) {
    if (!doc) {
      const p = Promise.resolve(null);
      p.lean = async () => null;
      return p;
    }
    const p = Promise.resolve(doc);
    p.lean = async () => ({ ...doc });
    return p;
  }

  function makeUserInstance(data) {
    const doc = {
      _id: data._id || new mongoose.Types.ObjectId(),
      name: data.name,
      email: data.email.toLowerCase(),
      phone: data.phone || '',
      password: data.password,
      role: data.role || 'user',
      tokenVersion: data.tokenVersion || 0,
      mustChangePassword: Boolean(data.mustChangePassword),
      passwordReset: data.passwordReset || {
        otpHash: null, otpExpiresAt: null, otpAttempts: 0, otpSentAt: null,
        resetTokenHash: null, resetTokenExpiresAt: null,
      },
      async save() {
        memUsers.set(this.email, this);
        return this;
      },
    };
    memUsers.set(doc.email, doc);
    return doc;
  }

  function makeOrderInstance(data) {
    const doc = {
      _id: data._id || new mongoose.Types.ObjectId(),
      notifiedStatuses: [],
      stockRestored: false,
      ...data,
      markModified() {},
      async save() {
        memOrders.set(this.orderId, this);
        return this;
      },
    };
    memOrders.set(doc.orderId, doc);
    return doc;
  }

  before(async () => {
    for (const k of SMTP_ENV_KEYS) savedEnv[k] = process.env[k];

    // Mock mongoose.connection.readyState === 1 without connecting to Atlas
    readyStateDescriptor = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', {
      configurable: true,
      get: () => 1,
    });

    // Save originals
    originals.User = { findOne: User.findOne, findById: User.findById, create: User.create, updateOne: User.updateOne };
    originals.Order = {
      findOne: Order.findOne,
      findById: Order.findById,
      findOneAndUpdate: Order.findOneAndUpdate,
      updateOne: Order.updateOne,
      create: Order.create,
    };
    originals.PaymentSession = {
      findOne: PaymentSession.findOne,
      findOneAndUpdate: PaymentSession.findOneAndUpdate,
      updateOne: PaymentSession.updateOne,
    };
    originals.Product = {
      findOneAndUpdate: Product.findOneAndUpdate,
      findByIdAndUpdate: Product.findByIdAndUpdate,
    };
    originals.Coupon = { findOneAndUpdate: Coupon.findOneAndUpdate };
    originals.Counter = { findOneAndUpdate: Counter.findOneAndUpdate };

    // Install deterministic in-memory stubs
    User.findOne = (q) => {
      const found = q?.email ? memUsers.get(String(q.email).toLowerCase()) || null : null;
      return makeLeanWrap(found);
    };
    User.findById = (id) => {
      const found = [...memUsers.values()].find((u) => String(u._id) === String(id)) || null;
      return makeLeanWrap(found);
    };
    User.create = async (data) => makeUserInstance(data);
    User.updateOne = async (filter, update) => {
      const target = [...memUsers.values()].find((u) =>
        (filter._id && String(u._id) === String(filter._id)) ||
        (filter.email && u.email === String(filter.email).toLowerCase())
      );
      if (!target) return { matchedCount: 0, modifiedCount: 0 };
      if (filter['passwordReset.otpHash'] !== undefined && target.passwordReset?.otpHash !== filter['passwordReset.otpHash']) {
        return { matchedCount: 0, modifiedCount: 0 };
      }
      if (Array.isArray(filter.$or)) {
        const sentAt = target.passwordReset?.otpSentAt;
        const ok = filter.$or.some((cond) => {
          const rule = cond['passwordReset.otpSentAt'];
          if (rule === null) return sentAt === null || sentAt === undefined;
          if (rule && rule.$exists === false) return sentAt === undefined;
          if (rule && rule.$lte instanceof Date) return sentAt instanceof Date && sentAt.getTime() <= rule.$lte.getTime();
          return false;
        });
        if (!ok) return { matchedCount: 0, modifiedCount: 0 };
      }
      if (update.$set) {
        for (const [key, val] of Object.entries(update.$set)) {
          if (key.includes('.')) {
            const parts = key.split('.');
            let cur = target;
            for (let i = 0; i < parts.length - 1; i++) {
              cur[parts[i]] = cur[parts[i]] || {};
              cur = cur[parts[i]];
            }
            cur[parts[parts.length - 1]] = val;
          } else {
            target[key] = val;
          }
        }
      }
      if (update.$inc) {
        for (const [key, delta] of Object.entries(update.$inc)) {
          target[key] = (Number(target[key]) || 0) + Number(delta);
        }
      }
      memUsers.set(target.email, target);
      return { matchedCount: 1, modifiedCount: 1 };
    };

    Order.findOne = (q) => {
      let found = null;
      for (const ord of memOrders.values()) {
        if (q?.orderId && ord.orderId === q.orderId) { found = ord; break; }
        if (q?.$or) {
          const hit = q.$or.some((cond) =>
            (cond['payment.razorpay_payment_id'] && ord.payment?.razorpay_payment_id === cond['payment.razorpay_payment_id']) ||
            (cond['payment.razorpay_order_id'] && ord.payment?.razorpay_order_id === cond['payment.razorpay_order_id'])
          );
          if (hit) { found = ord; break; }
        }
        if (q?.shiprocketOrderId && ord.shiprocketOrderId === q.shiprocketOrderId) { found = ord; break; }
      }
      return makeLeanWrap(found);
    };
    Order.findById = (id) => {
      const found = [...memOrders.values()].find((o) => String(o._id) === String(id)) || null;
      return makeLeanWrap(found);
    };
    Order.create = async (data) => makeOrderInstance(data);
    Order.findOneAndUpdate = async (filter, update) => {
      const ord = filter?.orderId ? memOrders.get(filter.orderId) : null;
      if (!ord) return null;
      if (filter.notifiedStatuses?.$ne && (ord.notifiedStatuses || []).includes(filter.notifiedStatuses.$ne)) {
        return null;
      }
      if (filter.status?.$ne && ord.status === filter.status.$ne) return null;
      if (filter.stockRestored?.$ne === true && ord.stockRestored === true) return null;
      if (update.$addToSet?.notifiedStatuses) {
        ord.notifiedStatuses = ord.notifiedStatuses || [];
        if (!ord.notifiedStatuses.includes(update.$addToSet.notifiedStatuses)) {
          ord.notifiedStatuses.push(update.$addToSet.notifiedStatuses);
        }
      }
      if (update.$set) {
        Object.assign(ord, update.$set);
      }
      return ord;
    };
    Order.updateOne = async (filter, update) => {
      const ord = filter?.orderId ? memOrders.get(filter.orderId) : null;
      if (!ord) return { modifiedCount: 0 };
      if (update.$pull?.notifiedStatuses) {
        ord.notifiedStatuses = (ord.notifiedStatuses || []).filter((s) => s !== update.$pull.notifiedStatuses);
      }
      if (update.$set) Object.assign(ord, update.$set);
      return { modifiedCount: 1 };
    };

    PaymentSession.findOne = (q) => {
      let found = null;
      for (const s of memSessions.values()) {
        if ((q?.razorpayOrderId && s.razorpayOrderId === q.razorpayOrderId) ||
            (q?.sessionId && s.sessionId === q.sessionId)) {
          found = s;
          break;
        }
      }
      return makeLeanWrap(found);
    };
    PaymentSession.findOneAndUpdate = async (filter, update) => {
      const s = [...memSessions.values()].find((x) =>
        x.razorpayOrderId === filter.razorpayOrderId &&
        (!filter.status?.$in || filter.status.$in.includes(x.status)) &&
        (filter.orderId !== null || x.orderId === null)
      );
      if (!s) return null;
      if (update.$set) Object.assign(s, update.$set);
      return s;
    };
    PaymentSession.updateOne = async (filter, update) => {
      const s = [...memSessions.values()].find((x) =>
        (filter._id && String(x._id) === String(filter._id)) ||
        (filter.razorpayOrderId && x.razorpayOrderId === filter.razorpayOrderId)
      );
      if (s && update.$set) Object.assign(s, update.$set);
      return { modifiedCount: s ? 1 : 0 };
    };

    Product.findOneAndUpdate = async (filter, update) => {
      const p = memProducts.get(String(filter._id));
      if (p && update.$inc?.stock) p.stock += update.$inc.stock;
      return p || null;
    };
    Product.findByIdAndUpdate = async (id, update) => {
      const p = memProducts.get(String(id));
      if (p && update.$inc?.stock) p.stock += update.$inc.stock;
      return p || null;
    };
    Coupon.findOneAndUpdate = async () => null;
    Counter.findOneAndUpdate = async () => ({ _id: 'orderId', seq: ++memOrderSeq });

    const app = express();
    app.use(express.json());
    app.use('/api/users', userRouter);
    app.use('/api/orders', orderRouter);
    app.use('/api/shiprocket', shiprocketRouter);
    app.use('/api/admin', adminMobileRouter);
    testServer = http.createServer(app);
    await new Promise((r) => testServer.listen(0, '127.0.0.1', r));
  });

  after(async () => {
    emailService.setEmailTransportForTest(null);
    emailService.setTransporterFactoryForTest(null);
    emailService.setBrevoClientForTest(null);
    emailService.resetEmailTransporter();
    setRazorpayClientForTest(null);

    if (testServer) {
      if (typeof testServer.closeAllConnections === 'function') testServer.closeAllConnections();
      await new Promise((r) => testServer.close(r));
    }

    for (const k of SMTP_ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }

    if (readyStateDescriptor) Object.defineProperty(mongoose.connection, 'readyState', readyStateDescriptor);
    else delete mongoose.connection.readyState;

    Object.assign(User, originals.User);
    Object.assign(Order, originals.Order);
    Object.assign(PaymentSession, originals.PaymentSession);
    Object.assign(Product, originals.Product);
    Object.assign(Coupon, originals.Coupon);
    Object.assign(Counter, originals.Counter);
  });

  beforeEach(() => {
    emailService.setEmailTransportForTest(null);
    emailService.setTransporterFactoryForTest(null);
    emailService.setBrevoClientForTest(null);
    emailService.resetEmailTransporter();
    delete process.env.BREVO_API_KEY;
    delete process.env.BREVO_TIMEOUT_MS;
    memUsers.clear();
    memOrders.clear();
    memSessions.clear();
    memProducts.clear();
  });

  it('reuses a single singleton module between emailService.js and legacy email.js', () => {
    assert.strictEqual(emailService, emailCompat);
    assert.equal(typeof emailService.verifySmtpConnection, 'function');
    assert.equal(typeof emailService.sendOrderConfirmationEmail, 'function');
    assert.equal(typeof emailService.sendPasswordResetOtpEmail, 'function');
  });

  it('parses SMTP env vars cleanly including SMTP_SECURE and EMAIL_FROM normalization', () => {
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_SECURE = 'false';
    process.env.SMTP_USER = 'bakery@gmail.com';
    process.env.SMTP_PASSWORD = 'abcd\u00A0efgh  ijkl mnop';
    process.env.EMAIL_FROM = 'Swamy Bakery bakery@gmail.com';

    const cfg = emailService.getSmtpConfig();
    assert.equal(cfg.configured, true);
    assert.equal(cfg.host, 'smtp.gmail.com');
    assert.equal(cfg.port, 587);
    assert.equal(cfg.secure, false);
    assert.equal(cfg.requireTLS, true);
    assert.equal(cfg.family, 4);
    assert.equal(cfg.pass, 'abcdefghijklmnop');
    assert.equal(cfg.from, 'Swamy Bakery <bakery@gmail.com>');
    assert.equal(cfg.configWarnings.length, 0);

    process.env.SMTP_SECURE = 'true';
    const mismatchCfg = emailService.getSmtpConfig();
    assert.equal(mismatchCfg.secure, true);
    assert.ok(mismatchCfg.configWarnings.some((w) => /587.*SMTP_SECURE=false/i.test(w)));

    const tlsClassified = emailService.classifySmtpError(
      Object.assign(new Error('wrong version number'), { code: 'ESOCKET', command: 'CONN' }),
      mismatchCfg
    );
    assert.equal(tlsClassified.errorCode, 'SMTP_TLS_MISMATCH');

    const summary = emailService.getPublicSmtpSummary();
    assert.equal('pass' in summary, false);
    assert.equal('user' in summary, false);
    assert.equal(summary.hasPassword, true);
    assert.equal(summary.hasUser, true);
  });

  it('verifies real Nodemailer SMTP connection and delivers HTML + text email over loopback mock SMTP', async () => {
    const mockSmtp = createMockSmtpServer();
    const port = await mockSmtp.start();
    try {
      process.env.SMTP_HOST = '127.0.0.1';
      process.env.SMTP_PORT = String(port);
      process.env.SMTP_SECURE = 'false';
      process.env.SMTP_USER = 'swamy-test@example.com';
      process.env.SMTP_PASSWORD = 'my-secret-app-password-999';
      process.env.EMAIL_FROM = 'Swamy Bakery <swamy-test@example.com>';
      process.env.ALLOW_LIVE_SMTP_IN_TEST = 'true';

      const verifyRes = await emailService.verifySmtpConnection();
      assert.equal(verifyRes.ok, true);
      assert.equal(verifyRes.configured, true);
      assert.equal(verifyRes.host, '127.0.0.1');
      assert.equal(verifyRes.port, port);
      assert.equal(verifyRes.secure, false);

      const sendRes = await emailService.sendPasswordResetOtpEmail({
        to: 'customer@example.com',
        name: 'Karthik',
        otp: '482913',
        expiresMinutes: 5,
      });
      assert.equal(sendRes.sent, true);
      assert.ok(sendRes.messageId);
      assert.equal(mockSmtp.received.length, 1);

      const raw = mockSmtp.received[0].rawData;
      assert.match(raw, /Content-Type: text\/plain/i);
      assert.match(raw, /Content-Type: text\/html/i);
      assert.match(raw, /Swamy Bakery/);
      assert.match(raw, /482913/);
      assert.match(raw, /#1F2A44/i);
      assert.match(raw, /#FFFCF7/i);
      assert.match(raw, /#C9962B/i);
      assert.match(raw, /#D9480F/i);
    } finally {
      delete process.env.ALLOW_LIVE_SMTP_IN_TEST;
      await mockSmtp.stop();
    }
  });

  it('handles SMTP authentication failure cleanly without exposing SMTP_PASSWORD in errors or logs', async () => {
    const secretPw = 'SUPER_SECRET_GOOGLE_APP_PASS_XYZ';
    const mockSmtp = createMockSmtpServer({ rejectAuth: true });
    const port = await mockSmtp.start();
    const capturedLogs = [];
    const origWarn = console.warn;
    const origErr = console.error;
    console.warn = (...args) => capturedLogs.push(args.join(' '));
    console.error = (...args) => capturedLogs.push(args.join(' '));

    try {
      process.env.SMTP_HOST = '127.0.0.1';
      process.env.SMTP_PORT = String(port);
      process.env.SMTP_SECURE = 'false';
      process.env.SMTP_USER = 'swamy-test@example.com';
      process.env.SMTP_PASSWORD = secretPw;
      process.env.ALLOW_LIVE_SMTP_IN_TEST = 'true';

      const verifyRes = await emailService.verifySmtpConnection();
      assert.equal(verifyRes.ok, false);
      assert.equal(verifyRes.errorCode, 'SMTP_AUTH_FAILED');

      const sendRes = await emailService.sendMail({
        to: 'customer@example.com',
        subject: 'Auth failure test',
        text: 'Hello',
        html: '<p>Hello</p>',
      });
      assert.equal(sendRes.sent, false);
      assert.equal(sendRes.errorCode, 'SMTP_AUTH_FAILED');

      const allOutput = `${verifyRes.error} ${sendRes.error} ${capturedLogs.join(' ')}`;
      assert.equal(allOutput.includes(secretPw), false, 'Plain SMTP_PASSWORD must never appear in errors/logs');
      assert.equal(allOutput.includes(Buffer.from(secretPw).toString('base64')), false, 'Base64 SMTP_PASSWORD must never appear in errors/logs');
    } finally {
      console.warn = origWarn;
      console.error = origErr;
      delete process.env.ALLOW_LIVE_SMTP_IN_TEST;
      await mockSmtp.stop();
    }
  });

  it('handles unconfigured SMTP and connection timeouts gracefully without throwing', async () => {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASSWORD;
    const uncfg = await emailService.verifySmtpConnection();
    assert.equal(uncfg.ok, false);
    assert.equal(uncfg.configured, false);
    assert.equal(uncfg.errorCode, 'SMTP_NOT_CONFIGURED');

    const stallSmtp = createMockSmtpServer({ stallOnConnect: true });
    const port = await stallSmtp.start();
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      process.env.SMTP_HOST = '127.0.0.1';
      process.env.SMTP_PORT = String(port);
      process.env.SMTP_SECURE = 'false';
      process.env.SMTP_USER = 'u@example.com';
      process.env.SMTP_PASSWORD = 'p';
      process.env.SMTP_CONNECTION_TIMEOUT_MS = '1000';
      process.env.SMTP_GREETING_TIMEOUT_MS = '1000';
      process.env.ALLOW_LIVE_SMTP_IN_TEST = 'true';

      const timedOut = await emailService.verifySmtpConnection();
      assert.equal(timedOut.ok, false);
      assert.ok(['SMTP_TIMEOUT', 'SMTP_CONNECTION_FAILED'].includes(timedOut.errorCode));
    } finally {
      console.warn = origWarn;
      delete process.env.ALLOW_LIVE_SMTP_IN_TEST;
      delete process.env.SMTP_CONNECTION_TIMEOUT_MS;
      delete process.env.SMTP_GREETING_TIMEOUT_MS;
      await stallSmtp.stop();
    }
  });

  it('completes full password-reset OTP flow (generic response, hashed OTP, cooldown, no reuse, reset, SMTP failure)', async () => {
    const email = 'reset.customer@example.com';
    const initialPw = 'InitialPass#1';
    const newPw = 'NewStrongPass#2';
    const hashed = await bcrypt.hash(initialPw, 10);
    makeUserInstance({ name: 'Anitha', email, phone: '9876543210', password: hashed });

    const sent = [];
    emailService.setEmailTransportForTest(async (msg) => {
      sent.push(msg);
      return { sent: true, messageId: `mock-${sent.length}` };
    });

    // 1. Unknown email returns generic response and sends 0 emails
    const unknownRes = await httpReq(testServer, 'POST', '/api/users/forgot-password', { email: 'nonexistent@example.com' });
    assert.equal(unknownRes.status, 200);
    assert.match(unknownRes.body.message, /If an account exists/i);
    assert.equal(sent.length, 0);

    // 2. SMTP authentication failure clears OTP state, returns 503 (never 500), and never leaks credentials or OTP
    const capturedLogs = [];
    const origWarn = console.warn;
    const origErr = console.error;
    console.warn = (...args) => capturedLogs.push(args.join(' '));
    console.error = (...args) => capturedLogs.push(args.join(' '));
    try {
      emailService.setEmailTransportForTest(async () => ({ sent: false, errorCode: 'SMTP_AUTH_FAILED', error: 'SMTP auth failed' }));
      const authFailRes = await httpReq(testServer, 'POST', '/api/users/forgot-password', { email });
      assert.equal(authFailRes.status, 503);
      assert.equal(memUsers.get(email).passwordReset.otpHash, null);
      assert.equal(memUsers.get(email).passwordReset.otpSentAt, null);

      // 2b. SMTP delivery timeout / connection failure also returns 503 and clears OTP state
      emailService.setEmailTransportForTest(async () => ({ sent: false, errorCode: 'SMTP_TIMEOUT', error: 'SMTP server connection timed out.' }));
      const deliveryFailRes = await httpReq(testServer, 'POST', '/api/users/forgot-password', { email });
      assert.equal(deliveryFailRes.status, 503);
      assert.equal(memUsers.get(email).passwordReset.otpHash, null);
      assert.equal(memUsers.get(email).passwordReset.otpSentAt, null);

      const logJoined = capturedLogs.join(' ');
      assert.equal(logJoined.includes(email), false, 'User email must not leak in auth recovery logs');
    } finally {
      console.warn = origWarn;
      console.error = origErr;
    }

    // 3. Valid forgot-password sends 6-digit OTP and stores only hash
    emailService.setEmailTransportForTest(async (msg) => {
      sent.push(msg);
      return { sent: true, messageId: `mock-${sent.length}` };
    });
    const reqOtp = await httpReq(testServer, 'POST', '/api/users/forgot-password', { email });
    assert.equal(reqOtp.status, 200);
    assert.match(reqOtp.body.message, /If an account exists/i);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, email);
    const otpMatch = sent[0].text.match(/\b(\d{6})\b/);
    assert.ok(otpMatch, '6-digit OTP should be delivered');
    const otp = otpMatch[1];

    const userDoc = memUsers.get(email);
    assert.ok(userDoc.passwordReset.otpHash);
    assert.notEqual(userDoc.passwordReset.otpHash, otp);
    assert.ok(userDoc.passwordReset.otpExpiresAt.getTime() > Date.now());

    // 4. Resend rate limiting (60s cooldown) enforced
    const earlyResend = await httpReq(testServer, 'POST', '/api/users/forgot-password', { email });
    assert.equal(earlyResend.status, 429);
    assert.equal(sent.length, 1);

    // 5. Wrong OTP rejected
    const wrongOtp = await httpReq(testServer, 'POST', '/api/users/verify-reset-otp', {
      email,
      otp: otp === '111111' ? '222222' : '111111',
    });
    assert.equal(wrongOtp.status, 400);

    // 5b. Expired OTP rejected & cleared, then re-issued cleanly
    const origExpiry = memUsers.get(email).passwordReset.otpExpiresAt;
    const origHash = memUsers.get(email).passwordReset.otpHash;
    memUsers.get(email).passwordReset.otpExpiresAt = new Date(Date.now() - 1000);
    const expiredRes = await httpReq(testServer, 'POST', '/api/users/verify-reset-otp', { email, otp });
    assert.equal(expiredRes.status, 400);
    assert.match(expiredRes.body.message, /expired/i);
    assert.equal(memUsers.get(email).passwordReset.otpHash, null);
    // Restore active OTP to continue end-to-end verification
    memUsers.get(email).passwordReset.otpHash = origHash;
    memUsers.get(email).passwordReset.otpExpiresAt = origExpiry;

    // 6. Valid OTP verified -> issues single-use resetToken & clears OTP
    const verifyOk = await httpReq(testServer, 'POST', '/api/users/verify-reset-otp', { email, otp });
    assert.equal(verifyOk.status, 200);
    assert.ok(verifyOk.body.resetToken);
    assert.equal(memUsers.get(email).passwordReset.otpHash, null);

    // 7. Reusing same OTP rejected
    const reuseOtp = await httpReq(testServer, 'POST', '/api/users/verify-reset-otp', { email, otp });
    assert.equal(reuseOtp.status, 400);

    // 8. Reset password succeeds, bumps tokenVersion, clears resetToken, sends confirmation email
    const resetOk = await httpReq(testServer, 'POST', '/api/users/reset-password', {
      email,
      resetToken: verifyOk.body.resetToken,
      newPassword: newPw,
      confirmPassword: newPw,
    });
    assert.equal(resetOk.status, 200);
    assert.equal(memUsers.get(email).tokenVersion, 1);
    await flushAsync();
    assert.equal(sent.length, 2);
    assert.match(sent[1].subject, /Password Was Reset/i);

    // 9. Reusing resetToken rejected
    const reuseToken = await httpReq(testServer, 'POST', '/api/users/reset-password', {
      email,
      resetToken: verifyOk.body.resetToken,
      newPassword: 'AnotherStrong#3',
      confirmPassword: 'AnotherStrong#3',
    });
    assert.equal(reuseToken.status, 400);

    // 10. Login works with new password & fails with old password
    const oldLogin = await httpReq(testServer, 'POST', '/api/users/login', { email, password: initialPw });
    assert.equal(oldLogin.status, 401);
    const newLogin = await httpReq(testServer, 'POST', '/api/users/login', { email, password: newPw });
    assert.equal(newLogin.status, 200);
    assert.ok(newLogin.body.token);
  });

  it('sends order confirmation ONLY after verified payment, prevents duplicate webhook emails, and handles shipped/delivered/cancelled', async () => {
    const sent = [];
    emailService.setEmailTransportForTest(async (msg) => {
      sent.push(msg);
      return { sent: true, messageId: `ord-${sent.length}` };
    });

    // 1. Unpaid / pending order MUST NEVER receive confirmation email
    const unpaid = makeOrderInstance({
      orderId: 'SWM-UNPAID-1',
      status: 'pending',
      payment: { method: 'online', status: 'pending' },
      address: { firstName: 'Ravi', email: 'ravi@example.com', line1: 'Main Rd', city: 'Neyyoor', pincode: '629802' },
      items: [{ name: 'Spicy Mixture', weight: '250g', qty: 1, price: 100 }],
      subtotal: 100, deliveryCharge: 79, total: 179,
    });
    const unpaidRes = await emailService.sendOrderConfirmationEmail(unpaid);
    assert.equal(unpaidRes.sent, false);
    assert.equal(unpaidRes.skipped, true);
    assert.equal(sent.length, 0);

    // 2. Verified Razorpay payment finalization sends Order Confirmation asynchronously
    const prodId = new mongoose.Types.ObjectId();
    memProducts.set(String(prodId), { _id: prodId, name: 'Banana Chips', stock: 50 });
    const session = {
      _id: new mongoose.Types.ObjectId(),
      sessionId: 'PS-EMAIL-TEST-1',
      razorpayOrderId: 'order_email_test_1',
      status: 'created',
      orderId: null,
      isOrphanPayment: false,
      mode: 'test',
      items: [{ id: String(prodId), name: 'Banana Chips <Crispy>', weight: '500g', qty: 2, price: 300 }],
      address: {
        firstName: 'Meena', lastName: 'K', phone: '9876543210', email: 'meena@example.com',
        line1: '12 Market Road', city: 'Neyyoor', state: 'Tamil Nadu', pincode: '629802',
      },
      subtotal: 600, discount: 60, couponCode: 'SWAMY10', deliveryCharge: 79, total: 619,
    };
    memSessions.set(session.sessionId, session);

    const fin1 = await finalizePaidSession({
      razorpayOrderId: 'order_email_test_1',
      razorpayPaymentId: 'pay_email_test_1',
      verifiedAmountPaise: 61900,
      verifiedCurrency: 'INR',
    });
    assert.equal(fin1.alreadyConfirmed, false);
    assert.equal(fin1.order.status, 'confirmed');
    await flushAsync();

    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'meena@example.com');
    assert.match(sent[0].subject, new RegExp(`Order Confirmed.*${fin1.order.orderId}`));
    assert.match(sent[0].html, /<!DOCTYPE html>/i);
    assert.match(sent[0].html, /meta name="viewport"/i);
    assert.match(sent[0].html, /#1F2A44/i);
    assert.match(sent[0].html, /#FFFCF7/i);
    assert.match(sent[0].html, /#C9962B/i);
    assert.match(sent[0].html, /#D9480F/i);
    assert.match(sent[0].html, /pay_email_test_1/);
    assert.match(sent[0].html, /SWAMY10/);
    assert.match(sent[0].html, /Banana Chips &lt;Crispy&gt;/);
    assert.match(sent[0].html, /swamybakery3@gmail\.com/);

    // 3. Duplicate webhook replay & concurrent confirmation calls send ZERO duplicate emails
    const fin2 = await finalizePaidSession({
      razorpayOrderId: 'order_email_test_1',
      razorpayPaymentId: 'pay_email_test_1',
      verifiedAmountPaise: 61900,
      verifiedCurrency: 'INR',
    });
    assert.equal(fin2.alreadyConfirmed, true);
    const [d1, d2] = await Promise.all([
      emailService.sendOrderConfirmationEmail(fin1.order),
      emailService.sendOrderConfirmationEmail(fin1.order),
    ]);
    assert.equal(d1.deduplicated, true);
    assert.equal(d2.deduplicated, true);
    await flushAsync();
    assert.equal(sent.length, 1);

    // 4. Admin updates order to 'shipped' -> sends Shipped email once
    const adminUser = makeUserInstance({ name: 'Admin', email: 'admin@swamybakery.in', password: 'x', role: 'admin', tokenVersion: 0 });
    const adminToken = jwt.sign({ id: String(adminUser._id), email: adminUser.email, role: 'admin', tv: 0 }, process.env.JWT_SECRET, { expiresIn: '1h' });

    fin1.order.courierName = 'Delhivery';
    fin1.order.awbCode = 'DLV987654321';
    const shipRes = await httpReq(testServer, 'PUT', `/api/orders/${fin1.order.orderId}`, { status: 'shipped' }, { Authorization: `Bearer ${adminToken}` });
    assert.equal(shipRes.status, 200);
    await flushAsync();
    assert.equal(sent.length, 2);
    assert.match(sent[1].subject, /Has Been Shipped/i);
    assert.match(sent[1].html, /Delhivery/);
    assert.match(sent[1].html, /DLV987654321/);

    // Duplicate shipped email prevented
    const dupShip = await emailService.sendOrderShippedEmail(fin1.order);
    assert.equal(dupShip.deduplicated, true);
    assert.equal(sent.length, 2);

    // 4b. Shiprocket webhook marks Out for Delivery -> sends Out for Delivery email once
    const srOfd = await httpReq(
      testServer,
      'POST',
      '/api/shiprocket/webhook',
      { order_id: fin1.order.orderId, current_status: 'Out for Delivery', awb: 'DLV987654321', courier_name: 'Delhivery' },
      { 'x-api-key': 'sr-email-test-token' }
    );
    assert.equal(srOfd.status, 200);
    await flushAsync();
    assert.equal(sent.length, 3);
    assert.match(sent[2].subject, /Out for Delivery/i);

    // 5. Shiprocket webhook marks Delivered -> sends Delivered email once (webhook retry sends 0 duplicates)
    const srDeliv1 = await httpReq(
      testServer,
      'POST',
      '/api/shiprocket/webhook',
      { order_id: fin1.order.orderId, current_status: 'Delivered', awb: 'DLV987654321', courier_name: 'Delhivery' },
      { 'x-api-key': 'sr-email-test-token' }
    );
    assert.equal(srDeliv1.status, 200);
    await flushAsync();
    assert.equal(sent.length, 4);
    assert.match(sent[3].subject, /Delivered/i);

    const srDelivRetry = await httpReq(
      testServer,
      'POST',
      '/api/shiprocket/webhook',
      { order_id: fin1.order.orderId, current_status: 'Delivered', awb: 'DLV987654321', courier_name: 'Delhivery' },
      { 'x-api-key': 'sr-email-test-token' }
    );
    assert.equal(srDelivRetry.status, 200);
    await flushAsync();
    assert.equal(sent.length, 4);

    // 6. Admin cancels another paid order -> processes refund and sends Order Cancelled email once
    setRazorpayClientForTest({
      payments: {
        refund: async () => ({ id: 'rfnd_test_999' }),
      },
    });
    const cancelOrd = makeOrderInstance({
      orderId: 'SWM-CANCEL-EMAIL-1',
      status: 'confirmed',
      payment: { method: 'online', status: 'paid', razorpay_payment_id: 'pay_cancel_1' },
      address: { firstName: 'Suresh', email: 'suresh@example.com', line1: 'Road 1', city: 'Neyyoor', pincode: '629802' },
      items: [{ id: String(prodId), name: 'Banana Chips', weight: '250g', qty: 1, price: 150 }],
      subtotal: 150, deliveryCharge: 79, total: 229,
    });
    const cancelRes1 = await httpReq(testServer, 'PUT', `/api/orders/${cancelOrd.orderId}`, { status: 'cancelled' }, { Authorization: `Bearer ${adminToken}` });
    assert.equal(cancelRes1.status, 200);
    await flushAsync();
    assert.equal(sent.length, 5);
    assert.match(sent[4].subject, /Cancelled/i);
    assert.match(sent[4].html, /rfnd_test_999/);
    assert.match(sent[4].html, /₹229/);

    // Repeat cancel does NOT send duplicate email
    const cancelRes2 = await httpReq(testServer, 'PUT', `/api/orders/${cancelOrd.orderId}`, { status: 'cancelled' }, { Authorization: `Bearer ${adminToken}` });
    assert.equal(cancelRes2.status, 200);
    assert.equal(cancelRes2.body.alreadyCancelled, true);
    await flushAsync();
    assert.equal(sent.length, 5);
  });

  it('never reverses successful payment or blocks order creation when SMTP fails, and allows retry after recovery', async () => {
    emailService.setEmailTransportForTest(async () => {
      throw Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535 });
    });

    const prodId = new mongoose.Types.ObjectId();
    memProducts.set(String(prodId), { _id: prodId, name: 'Thenkuzhal', stock: 30 });
    const session = {
      _id: new mongoose.Types.ObjectId(),
      sessionId: 'PS-SMTP-FAIL-1',
      razorpayOrderId: 'order_smtp_fail_1',
      status: 'created',
      orderId: null,
      isOrphanPayment: false,
      mode: 'test',
      items: [{ id: String(prodId), name: 'Thenkuzhal', weight: '250g', qty: 2, price: 75 }],
      address: {
        firstName: 'Divya', phone: '9876543210', email: 'divya@example.com',
        line1: 'Temple St', city: 'Neyyoor', state: 'Tamil Nadu', pincode: '629802',
      },
      subtotal: 150, discount: 0, deliveryCharge: 79, total: 229,
    };
    memSessions.set(session.sessionId, session);

    // Order finalization MUST succeed despite SMTP throwing EAUTH
    const fin = await finalizePaidSession({
      razorpayOrderId: 'order_smtp_fail_1',
      razorpayPaymentId: 'pay_smtp_fail_1',
      verifiedAmountPaise: 22900,
      verifiedCurrency: 'INR',
    });
    assert.equal(fin.order.status, 'confirmed');
    assert.equal(fin.order.payment.status, 'paid');
    await flushAsync();

    // Order remains intact and marker was released so recovery retry succeeds
    assert.equal(memOrders.get(fin.order.orderId).status, 'confirmed');
    assert.equal(memOrders.get(fin.order.orderId).notifiedStatuses.includes('email:confirmed'), false);

    const recovered = [];
    emailService.setEmailTransportForTest(async (msg) => {
      recovered.push(msg);
      return { sent: true, messageId: 'recovered-1' };
    });
    const retryRes = await emailService.sendOrderConfirmationEmail(fin.order);
    assert.equal(retryRes.sent, true);
    assert.equal(recovered.length, 1);
    assert.equal(memOrders.get(fin.order.orderId).notifiedStatuses.includes('email:confirmed'), true);
  });

  it('allows same-origin Flarelax Deploy POST /api/users/forgot-password and returns 403 (not 500) for disallowed cross-origin', async () => {
    const savedMongo = process.env.MONGO_URI;
    process.env.MONGO_URI = '';
    const realApp = require('../server');
    const srv = http.createServer(realApp);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const flarelaxSameOrigin = await httpReq(
        srv,
        'POST',
        '/api/users/forgot-password',
        { email: 'unregistered@example.com' },
        {
          'X-Forwarded-Host': 'swamybakery.flarelax.app',
          'X-Forwarded-Proto': 'https',
          Origin: 'https://swamybakery.flarelax.app',
        }
      );
      assert.equal(flarelaxSameOrigin.status, 200);
      assert.match(flarelaxSameOrigin.body.message, /If an account exists/i);

      const badCrossOrigin = await httpReq(
        srv,
        'POST',
        '/api/users/forgot-password',
        { email: 'unregistered@example.com' },
        {
          'X-Forwarded-Host': 'swamybakery.flarelax.app',
          'X-Forwarded-Proto': 'https',
          Origin: 'https://evil-attacker.example.com',
        }
      );
      assert.equal(badCrossOrigin.status, 403);
      assert.notEqual(badCrossOrigin.status, 500);
      assert.ok(badCrossOrigin.body.requestId, 'Error response should include requestId');
    } finally {
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
      process.env.MONGO_URI = savedMongo;
    }
  });

  it('diagnostic SMTP verify succeeds with missing EMAIL_FROM and sends ZERO emails', async () => {
    const mockSmtp = createMockSmtpServer();
    const port = await mockSmtp.start();
    try {
      process.env.SMTP_HOST = '127.0.0.1';
      process.env.SMTP_PORT = String(port);
      process.env.SMTP_SECURE = 'false';
      process.env.SMTP_USER = 'swamybakery3@gmail.com';
      process.env.SMTP_PASSWORD = 'diag-app-password-only';
      delete process.env.EMAIL_FROM;
      process.env.ALLOW_LIVE_SMTP_IN_TEST = 'true';

      const cfg = emailService.getSmtpConfig();
      assert.equal(cfg.configured, true);
      assert.equal(cfg.from, 'Swamy Bakery <swamybakery3@gmail.com>');

      const res = await emailService.verifySmtpConnection();
      assert.equal(res.ok, true);
      assert.equal(res.configured, true);
      assert.equal(mockSmtp.received.length, 0, 'Diagnostic SMTP verify must NOT send any email');
    } finally {
      delete process.env.ALLOW_LIVE_SMTP_IN_TEST;
      await mockSmtp.stop();
    }
  });

  it('logs requestId and redacted stack on unexpected forgot-password errors without exposing secrets, emails, or OTPs', async () => {
    const savedSecret = process.env.SMTP_PASSWORD;
    process.env.SMTP_PASSWORD = 'TOP_SECRET_SMTP_PASS_99';
    const prevUpdateOne = User.updateOne;
    const captured = [];
    const origErr = console.error;
    console.error = (...args) => captured.push(args.join(' '));

    try {
      const email = 'leakcheck@example.com';
      makeUserInstance({ name: 'LeakCheck', email, password: 'x' });
      User.updateOne = async () => {
        throw new Error('DB write failed for leakcheck@example.com otp=654321 secret=TOP_SECRET_SMTP_PASS_99');
      };

      const res = await httpReq(testServer, 'POST', '/api/users/forgot-password', { email });
      assert.equal(res.status, 500);
      assert.ok(res.body.requestId, 'HTTP 500 response must include requestId');

      const joined = captured.join('\n');
      assert.ok(joined.includes(res.body.requestId), 'Server error log must contain matching requestId');
      assert.ok(joined.includes('"stack"'), 'Server error log must include redacted stack trace');
      assert.equal(joined.includes('leakcheck@example.com'), false, 'Email must be redacted in logs');
      assert.equal(joined.includes('654321'), false, '6-digit OTP must be redacted in logs');
      assert.equal(joined.includes('TOP_SECRET_SMTP_PASS_99'), false, 'SMTP_PASSWORD must be redacted in logs');
    } finally {
      User.updateOne = prevUpdateOne;
      console.error = origErr;
      if (savedSecret === undefined) delete process.env.SMTP_PASSWORD;
      else process.env.SMTP_PASSWORD = savedSecret;
    }
  });

  it('prevents duplicate OTP emails when Send Verification Code is double-clicked concurrently', async () => {
    const email = 'doubleclick@example.com';
    makeUserInstance({ name: 'DoubleClick', email, password: 'x' });
    const sent = [];
    emailService.setEmailTransportForTest(async (msg) => {
      await flushAsync(20);
      sent.push(msg);
      return { sent: true, messageId: `dc-${sent.length}` };
    });

    const [r1, r2] = await Promise.all([
      httpReq(testServer, 'POST', '/api/users/forgot-password', { email }),
      httpReq(testServer, 'POST', '/api/users/forgot-password', { email }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 429]);
    assert.equal(sent.length, 1, 'Exactly one OTP email must be sent on concurrent double-clicks');
  });

  it('classifies Flarelax hosting port blocks, port-587-only blocks, auth failures, and healthy SMTP in runSmtpDiagnostics', async () => {
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_SECURE = 'false';
    process.env.SMTP_USER = 'bakery@gmail.com';
    process.env.SMTP_PASSWORD = 'abcd efgh ijkl mnop';
    process.env.EMAIL_FROM = 'Swamy Bakery <bakery@gmail.com>';

    // 1. Both ports blocked by hosting firewall
    const bothBlocked = await emailService.runSmtpDiagnostics({
      probes: {
        dns: async () => ({ ok: true, ipv4Count: 1, ipv6Count: 1, ipv4Sample: '192.178.211.109', durationMs: 5 }),
        tcp: async (h, port) => ({ port, reachable: false, code: 'ETIMEDOUT', durationMs: 5000 }),
        tls: async (h, port) => ({ port, ok: false, code: 'ETIMEDOUT', durationMs: 5000 }),
        verify: async () => ({ ok: false, configured: true, errorCode: 'SMTP_TIMEOUT', rawCode: 'ETIMEDOUT', error: 'Timed out' }),
      },
    });
    assert.equal(bothBlocked.ok, false);
    assert.equal(bothBlocked.diagnosis.code, 'HOSTING_BLOCKS_SMTP_PORTS');
    assert.equal(bothBlocked.diagnosis.category, 'hosting_network_restriction');
    assert.equal(bothBlocked.config.gmailAppPasswordFormatValid, true);
    assert.equal(bothBlocked.config.gmailAppPasswordWhitespaceNormalized, true);
    assert.equal(bothBlocked.config.emailFromMatchesUser, true);
    assert.equal(JSON.stringify(bothBlocked).includes('abcdefghijklmnop'), false);
    assert.equal(JSON.stringify(bothBlocked).includes('bakery@gmail.com'), false);

    // 2. Port 587 blocked, port 465 reachable
    const only587Blocked = await emailService.runSmtpDiagnostics({
      probes: {
        dns: async () => ({ ok: true, ipv4Count: 1, ipv6Count: 0, ipv4Sample: '192.178.211.109', durationMs: 5 }),
        tcp: async (h, port) => ({ port, reachable: port === 465, code: port === 465 ? null : 'ETIMEDOUT', durationMs: 50 }),
        tls: async (h, port) => ({ port, ok: true, authorized: true, protocol: 'TLSv1.3', durationMs: 80 }),
        verify: async () => ({ ok: false, configured: true, errorCode: 'SMTP_TIMEOUT', rawCode: 'ETIMEDOUT', error: 'Timed out' }),
      },
    });
    assert.equal(only587Blocked.diagnosis.code, 'PORT_587_BLOCKED_TRY_465');

    // 3. Ports & TLS ok, Gmail rejects credentials (535)
    const authRejected = await emailService.runSmtpDiagnostics({
      probes: {
        dns: async () => ({ ok: true, ipv4Count: 1, ipv6Count: 0, ipv4Sample: '192.178.211.109', durationMs: 5 }),
        tcp: async (h, port) => ({ port, reachable: true, banner: port === 587 ? '220 smtp.gmail.com ESMTP' : null, durationMs: 20 }),
        tls: async (h, port) => ({ port, ok: true, authorized: true, protocol: 'TLSv1.3', durationMs: 50 }),
        verify: async () => ({ ok: false, configured: true, errorCode: 'SMTP_AUTH_FAILED', rawCode: 'EAUTH', responseCode: 535, command: 'AUTH PLAIN', error: 'Auth failed' }),
      },
    });
    assert.equal(authRejected.diagnosis.code, 'GMAIL_AUTH_FAILED');
    assert.equal(authRejected.diagnosis.category, 'credentials');

    // 4. All healthy
    const healthy = await emailService.runSmtpDiagnostics({
      probes: {
        dns: async () => ({ ok: true, ipv4Count: 1, ipv6Count: 0, ipv4Sample: '192.178.211.109', durationMs: 5 }),
        tcp: async (h, port) => ({ port, reachable: true, durationMs: 20 }),
        tls: async (h, port) => ({ port, ok: true, authorized: true, protocol: 'TLSv1.3', durationMs: 50 }),
        verify: async () => ({ ok: true, configured: true, durationMs: 120 }),
      },
    });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.diagnosis.code, 'OK');
  });

  it('enforces admin-only auth on GET /api/admin/smtp-diagnostics and never leaks credentials', async () => {
    const adminUser = makeUserInstance({ name: 'Admin', email: 'admin-diag@swamybakery.in', password: 'x', role: 'admin', tokenVersion: 0 });
    const custUser = makeUserInstance({ name: 'Customer', email: 'cust-diag@swamybakery.in', password: 'x', role: 'user', tokenVersion: 0 });
    const adminToken = jwt.sign({ id: String(adminUser._id), email: adminUser.email, role: 'admin', tv: 0 }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const custToken = jwt.sign({ id: String(custUser._id), email: custUser.email, role: 'user', tv: 0 }, process.env.JWT_SECRET, { expiresIn: '1h' });

    // Unauthenticated -> 401
    const noAuth = await httpReq(testServer, 'GET', '/api/admin/smtp-diagnostics');
    assert.equal(noAuth.status, 401);

    // Non-admin customer -> 403
    const nonAdmin = await httpReq(testServer, 'GET', '/api/admin/smtp-diagnostics', null, { Authorization: `Bearer ${custToken}` });
    assert.equal(nonAdmin.status, 403);

    // Admin with unconfigured local host (instantaneous, no external socket required) -> 200 & zero secrets
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_SECURE = 'false';
    process.env.SMTP_USER = 'secret-admin-sender@gmail.com';
    process.env.SMTP_PASSWORD = 'ULTRA_SECRET_APP_PASS';
    delete process.env.EMAIL_FROM;

    const adminRes = await httpReq(testServer, 'GET', '/api/admin/smtp-diagnostics', null, { Authorization: `Bearer ${adminToken}` });
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.body.success, true);
    assert.equal(adminRes.body.envPresence.SMTP_HOST, true);
    assert.equal(adminRes.body.envPresence.SMTP_USER, true);
    assert.equal(adminRes.body.envPresence.SMTP_PASSWORD, true);
    assert.equal(adminRes.body.envPresence.EMAIL_FROM, false);
    assert.ok(adminRes.body.checks.dns);
    assert.ok(adminRes.body.checks.tcp587);
    assert.ok(adminRes.body.checks.tcp465);
    assert.ok(adminRes.body.diagnosis.code);
    assert.equal(adminRes.text.includes('ULTRA_SECRET_APP_PASS'), false);
    assert.equal(adminRes.text.includes('secret-admin-sender@gmail.com'), false);
  });

  it('delivers OTP and order emails via Brevo HTTPS API (POST /v3/smtp/email) when BREVO_API_KEY is configured', async () => {
    const brevoCalls = [];
    process.env.BREVO_API_KEY = 'xkeysib-test-live-key-999999';
    process.env.EMAIL_FROM = 'Swamy Bakery verified-sender@gmail.com';
    // Even if SMTP vars exist, Brevo MUST take priority when BREVO_API_KEY is set
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_USER = 'fallback@gmail.com';
    process.env.SMTP_PASSWORD = 'abcd efgh ijkl mnop';

    assert.equal(emailService.getActiveEmailProvider(), 'brevo');

    emailService.setBrevoClientForTest({
      post: async (url, payload, config) => {
        brevoCalls.push({ url, payload, config });
        return { status: 201, data: { messageId: `<brevo-msg-${brevoCalls.length}@smtp-relay.mailin.fr>` } };
      },
      get: async (url, config) => {
        brevoCalls.push({ method: 'GET', url, config });
        return { status: 200, data: { email: 'verified-sender@gmail.com' } };
      },
    });

    // 1. Direct OTP email via Brevo HTTPS API
    const otpRes = await emailService.sendPasswordResetOtpEmail({
      to: 'customer@example.com',
      name: 'Priya',
      otp: '739104',
      expiresMinutes: 5,
    });
    assert.equal(otpRes.sent, true);
    assert.equal(otpRes.provider, 'brevo');
    assert.equal(otpRes.messageId, '<brevo-msg-1@smtp-relay.mailin.fr>');
    assert.equal(brevoCalls.length, 1);
    assert.equal(brevoCalls[0].url, 'https://api.brevo.com/v3/smtp/email');
    assert.equal(brevoCalls[0].config.headers['api-key'], 'xkeysib-test-live-key-999999');
    assert.deepEqual(brevoCalls[0].payload.sender, { name: 'Swamy Bakery', email: 'verified-sender@gmail.com' });
    assert.deepEqual(brevoCalls[0].payload.to, [{ email: 'customer@example.com' }]);
    assert.match(brevoCalls[0].payload.htmlContent, /739104/);
    assert.match(brevoCalls[0].payload.textContent, /739104/);

    // 2. End-to-end POST /api/users/forgot-password using Brevo HTTPS API
    const userEmail = 'brevo.e2e@example.com';
    makeUserInstance({ name: 'Brevo User', email: userEmail, password: 'x' });
    const fpRes = await httpReq(testServer, 'POST', '/api/users/forgot-password', { email: userEmail });
    assert.equal(fpRes.status, 200);
    assert.equal(brevoCalls.length, 2);
    assert.equal(brevoCalls[1].payload.to[0].email, userEmail);

    // 3. Unconfirmed 200/201 response without messageId MUST NOT report sent: true
    emailService.setBrevoClientForTest({
      post: async () => ({ status: 201, data: {} }),
    });
    const unconfirmed = await emailService.sendMail({
      to: 'customer@example.com',
      subject: 'Unconfirmed test',
      text: 'Test',
      html: '<p>Test</p>',
    });
    assert.equal(unconfirmed.sent, false);
    assert.equal(unconfirmed.provider, 'brevo');
    assert.equal(unconfirmed.errorCode, 'BREVO_UNCONFIRMED_RESPONSE');
  });

  it('handles Brevo authentication failure (401), API timeout, rate limiting (429), and missing sender without leaking secrets', async () => {
    const secretKey = 'xkeysib-SUPER_SECRET_BREVO_API_KEY_12345';
    process.env.BREVO_API_KEY = secretKey;
    process.env.EMAIL_FROM = 'Swamy Bakery <verified-sender@gmail.com>';

    const capturedLogs = [];
    const origErr = console.error;
    const origWarn = console.warn;
    console.error = (...args) => capturedLogs.push(args.join(' '));
    console.warn = (...args) => capturedLogs.push(args.join(' '));

    try {
      // 1. Auth failure (401)
      emailService.setBrevoClientForTest({
        post: async () => {
          const e = new Error(`Request failed with status code 401 (${secretKey})`);
          e.response = { status: 401, data: { code: 'unauthorized', message: `Key not found: ${secretKey}` } };
          throw e;
        },
      });
      const userEmail = 'brevo.fail@example.com';
      makeUserInstance({ name: 'Fail User', email: userEmail, password: 'x' });
      const fpAuthFail = await httpReq(testServer, 'POST', '/api/users/forgot-password', { email: userEmail });
      assert.equal(fpAuthFail.status, 503);
      assert.ok(fpAuthFail.body.requestId);
      // OTP must be rolled back on Brevo failure
      assert.equal(memUsers.get(userEmail).passwordReset.otpHash, null);
      assert.equal(memUsers.get(userEmail).passwordReset.otpSentAt, null);

      const authRes = await emailService.sendMail({ to: 'a@example.com', subject: 'Test', text: 'Hi', html: '<p>Hi</p>' });
      assert.equal(authRes.sent, false);
      assert.equal(authRes.provider, 'brevo');
      assert.equal(authRes.errorCode, 'BREVO_AUTH_FAILED');
      assert.equal(authRes.httpStatus, 401);

      // 2. API timeout (ECONNABORTED)
      emailService.setBrevoClientForTest({
        post: async () => {
          const e = new Error('timeout of 10000ms exceeded');
          e.code = 'ECONNABORTED';
          throw e;
        },
      });
      const timeoutRes = await emailService.sendMail({ to: 'a@example.com', subject: 'Test', text: 'Hi', html: '<p>Hi</p>' });
      assert.equal(timeoutRes.sent, false);
      assert.equal(timeoutRes.provider, 'brevo');
      assert.equal(timeoutRes.errorCode, 'BREVO_TIMEOUT');

      // 3. Rate limit (429)
      emailService.setBrevoClientForTest({
        post: async () => {
          const e = new Error('Too Many Requests');
          e.response = {
            status: 429,
            headers: { 'retry-after': '60' },
            data: { code: 'too_many_requests', message: 'Rate limit exceeded' },
          };
          throw e;
        },
      });
      const rateRes = await emailService.sendMail({ to: 'a@example.com', subject: 'Test', text: 'Hi', html: '<p>Hi</p>' });
      assert.equal(rateRes.sent, false);
      assert.equal(rateRes.provider, 'brevo');
      assert.equal(rateRes.errorCode, 'BREVO_RATE_LIMITED');
      assert.equal(rateRes.httpStatus, 429);
      assert.equal(rateRes.retryAfter, 60);

      // 4. Missing sender email (both EMAIL_FROM and SMTP_USER unset)
      delete process.env.EMAIL_FROM;
      delete process.env.SMTP_USER;
      const noSenderRes = await emailService.sendMail({ to: 'a@example.com', subject: 'Test', text: 'Hi', html: '<p>Hi</p>' });
      assert.equal(noSenderRes.sent, false);
      assert.equal(noSenderRes.errorCode, 'BREVO_SENDER_MISSING');

      // Verify zero credential leakage across all errors & logs
      const allOutput = `${authRes.error} ${timeoutRes.error} ${rateRes.error} ${capturedLogs.join('\n')}`;
      assert.equal(allOutput.includes(secretKey), false, 'BREVO_API_KEY must never appear in errors or logs');
    } finally {
      console.error = origErr;
      console.warn = origWarn;
    }
  });

  it('falls back to Nodemailer SMTP when BREVO_API_KEY is unset and reports OK in diagnostics when Brevo HTTPS API verifies even if SMTP ports are blocked', async () => {
    // 1. Fallback to SMTP when BREVO_API_KEY is not configured
    delete process.env.BREVO_API_KEY;
    const mockSmtp = createMockSmtpServer();
    const port = await mockSmtp.start();
    try {
      process.env.SMTP_HOST = '127.0.0.1';
      process.env.SMTP_PORT = String(port);
      process.env.SMTP_SECURE = 'false';
      process.env.SMTP_USER = 'local-dev@example.com';
      process.env.SMTP_PASSWORD = 'local-dev-password';
      process.env.EMAIL_FROM = 'Swamy Bakery <local-dev@example.com>';
      process.env.ALLOW_LIVE_SMTP_IN_TEST = 'true';

      assert.equal(emailService.getActiveEmailProvider(), 'smtp');
      const smtpRes = await emailService.sendMail({
        to: 'dev@example.com',
        subject: 'SMTP Fallback Verification',
        text: 'Hello via SMTP fallback',
        html: '<p>Hello via SMTP fallback</p>',
      });
      assert.equal(smtpRes.sent, true);
      assert.equal(smtpRes.provider, 'smtp');
      assert.equal(mockSmtp.received.length, 1);
    } finally {
      delete process.env.ALLOW_LIVE_SMTP_IN_TEST;
      await mockSmtp.stop();
    }

    // 2. Brevo active on Flarelax where SMTP ports 587 & 465 return ECONNREFUSED -> diagnostics report OK (no email sent)
    process.env.BREVO_API_KEY = 'xkeysib-flarelax-prod-key';
    process.env.EMAIL_FROM = 'Swamy Bakery <swamybakery3@gmail.com>';
    emailService.setBrevoClientForTest({
      get: async (url) => {
        assert.equal(url, 'https://api.brevo.com/v3/account');
        return { status: 200, data: { email: 'swamybakery3@gmail.com' } };
      },
      post: async () => {
        throw new Error('Diagnostic verify must NEVER call POST /v3/smtp/email');
      },
    });

    const diag = await emailService.runSmtpDiagnostics({
      probes: {
        dns: async () => ({ ok: true, ipv4Count: 1, ipv6Count: 1, ipv4Sample: '192.178.158.109', durationMs: 1 }),
        tcp: async (h, p) => ({ port: p, reachable: false, code: 'ECONNREFUSED', durationMs: 2 }),
        tls: async (h, p) => ({ port: p, ok: false, skipped: true, durationMs: 0 }),
      },
    });
    assert.equal(diag.activeProvider, 'brevo');
    assert.equal(diag.ok, true);
    assert.equal(diag.diagnosis.code, 'OK');
    assert.equal(diag.envPresence.BREVO_API_KEY, true);
    assert.equal(diag.checks.brevoVerify.ok, true);
    assert.equal(JSON.stringify(diag).includes('xkeysib-flarelax-prod-key'), false);
  });
});
