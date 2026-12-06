const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { optionalAuth, auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const Order = require('../models/Order');
const PaymentSession = require('../models/PaymentSession');
const PaymentAuditLog = require('../models/PaymentAuditLog');
const { calculateOrderTotals } = require('../utils/pricing');
const { getCachedPincodeServiceability, parseItemWeightKg } = require('../services/shiprocket');
const { finalizePaidSession } = require('../services/orderFinalizer');
const {
  recordAuditLog,
  handleOrphanCapturedPayment,
  reconcileSingleSession,
  runReconciliationSweep,
} = require('../services/reconciliation');
const {
  getRazorpayConfig,
  getRazorpayClient,
  withRazorpayTimeout,
  formatRazorpayError,
  verifyWebhookSignature,
} = require('../services/razorpay');
const { logSecurityEvent } = require('../services/securityLogger');
const { getRequestId, classifyCheckoutError, logCheckoutEvent } = require('../utils/checkoutLogger');

// Single-flight in-process guard so concurrent requests with the same idempotencyKey
// coalesce onto ONE Razorpay orders.create() call and never create duplicate Razorpay orders.
const _inFlightCreateOrders = new Map();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateAddress(address) {
  if (!address || typeof address !== 'object') return 'Delivery address is required';
  if (!address.firstName || !String(address.firstName).trim()) return 'First name is required';
  const digits = String(address.phone || '').replace(/\D/g, '');
  if (digits.length < 10) return 'Valid 10-digit phone number is required';
  if (address.email !== undefined && address.email !== null) {
    if (typeof address.email !== 'string') return 'Please enter a valid email address';
    const trimmedEmail = address.email.trim();
    if (trimmedEmail.length > 0 && !EMAIL_RE.test(trimmedEmail)) {
      return 'Please enter a valid email address';
    }
  }
  if (!address.line1 || !String(address.line1).trim()) return 'Delivery address line 1 is required';
  if (!address.pincode || !/^\d{6}$/.test(String(address.pincode).trim())) return 'Valid 6-digit pincode is required';
  return null;
}

function normalizeCheckoutAddress(address) {
  const cleanEmail = typeof address?.email === 'string' ? address.email.trim() : '';
  return {
    ...address,
    email: cleanEmail,
  };
}

// ── CREATE TEMPORARY PAYMENT SESSION + RAZORPAY ORDER ─────────
router.post('/create-order', optionalAuth, async (req, res) => {
  const reqStart = Date.now();
  const requestId = getRequestId(req, res);
  const { orderData } = req.body || {};
  const idempotencyKey = (orderData?.idempotencyKey || req.headers['x-idempotency-key'] || '').toString().trim() || null;
  const isRetry = String(req.headers['x-checkout-retry'] || '').toLowerCase() === 'true';
  const timings = {};

  try {
    if (!orderData || !Array.isArray(orderData.items) || !orderData.items.length) {
      logCheckoutEvent({ requestId, attemptKey: idempotencyKey, endpoint: '/api/payments/create-order', durationMs: Date.now() - reqStart, status: 400, errorCategory: 'validation', retried: isRetry, detail: 'Empty items' });
      return res.status(400).json({ success: false, message: 'Invalid order data' });
    }
    if (orderData.paymentMethod && String(orderData.paymentMethod).toLowerCase() === 'cod') {
      logCheckoutEvent({ requestId, attemptKey: idempotencyKey, endpoint: '/api/payments/create-order', durationMs: Date.now() - reqStart, status: 400, errorCategory: 'validation', retried: isRetry, detail: 'COD rejected' });
      return res.status(400).json({ success: false, message: 'Cash on Delivery (COD) is not supported. Please pay online via Razorpay.' });
    }

    const addrErr = validateAddress(orderData.address);
    if (addrErr) {
      logCheckoutEvent({ requestId, attemptKey: idempotencyKey, endpoint: '/api/payments/create-order', durationMs: Date.now() - reqStart, status: 400, errorCategory: 'validation', retried: isRetry, detail: addrErr });
      return res.status(400).json({ success: false, message: addrErr });
    }
    const normalizedAddress = normalizeCheckoutAddress(orderData.address);
    const mongoose = require('mongoose');
    if (mongoose.connection.readyState !== 1) {
      logCheckoutEvent({ requestId, attemptKey: idempotencyKey, endpoint: '/api/payments/create-order', durationMs: Date.now() - reqStart, status: 503, errorCategory: 'mongodb', retried: isRetry, detail: 'MongoDB not ready' });
      return res.status(503).json({ success: false, message: 'Database service temporarily unavailable. Please try again shortly.' });
    }

    // Acquire synchronous single-flight lock per idempotencyKey BEFORE any await
    // so concurrent requests coalesce onto ONE Razorpay orders.create() call.
    let releaseInFlight = null;
    if (idempotencyKey) {
      while (_inFlightCreateOrders.has(idempotencyKey)) {
        try { await _inFlightCreateOrders.get(idempotencyKey); } catch {}
      }
      let resolveLock;
      const lockPromise = new Promise(r => { resolveLock = r; });
      _inFlightCreateOrders.set(idempotencyKey, lockPromise);
      releaseInFlight = () => {
        if (_inFlightCreateOrders.get(idempotencyKey) === lockPromise) {
          _inFlightCreateOrders.delete(idempotencyKey);
        }
        resolveLock();
      };
    }

    try {
      const tPricing = Date.now();
      const [totals, existingSession] = await Promise.all([
        calculateOrderTotals(orderData.items, orderData.couponCode),
        idempotencyKey ? PaymentSession.findOne({ idempotencyKey }) : Promise.resolve(null),
      ]);
      timings.pricingAndIdemMs = Date.now() - tPricing;

    const { validatedItems, subtotal, discount, couponCode, deliveryCharge, total } = totals;

    // Fast non-blocking serviceability check: ONLY consult in-memory cache (0ms).
    // Never block Razorpay order creation on a live Shiprocket HTTP round-trip (up to 8-15s).
    const totalWeightKg = Math.max(
      0.2,
      Number(validatedItems.reduce((sum, i) => sum + parseItemWeightKg(i.weight) * (i.qty || 1), 0).toFixed(2))
    );
    const cachedSr = getCachedPincodeServiceability(orderData.address.pincode, totalWeightKg);
    if (cachedSr && cachedSr.deliveryAvailable === false) {
      logCheckoutEvent({ requestId, attemptKey: idempotencyKey, endpoint: '/api/payments/create-order', durationMs: Date.now() - reqStart, status: 400, errorCategory: 'shiprocket', retried: isRetry, timings, detail: 'Cached unserviceable pincode' });
      return res.status(400).json({
        success: false,
        message: `Sorry, courier delivery is currently unavailable for pincode ${orderData.address.pincode}.`,
      });
    }

    const { keyId, mode } = getRazorpayConfig();

    if (existingSession) {
      if (existingSession.status === 'paid' && existingSession.orderId) {
        logSecurityEvent({ type: 'duplicate_payment_attempt', severity: 'warning', req, detail: `Duplicate checkout for confirmed order ${existingSession.orderId}` });
        logCheckoutEvent({ requestId, sessionId: existingSession.sessionId, attemptKey: idempotencyKey, endpoint: '/api/payments/create-order', durationMs: Date.now() - reqStart, status: 409, errorCategory: 'conflict', retried: isRetry, timings, detail: 'Already paid order' });
        return res.status(409).json({
          success: false,
          alreadyConfirmed: true,
          message: 'Order already placed for this checkout session',
          mongoOrderId: existingSession.orderId,
          sessionId: existingSession.sessionId,
        });
      }
      if (existingSession.status === 'processing') {
        logCheckoutEvent({ requestId, sessionId: existingSession.sessionId, attemptKey: idempotencyKey, endpoint: '/api/payments/create-order', durationMs: Date.now() - reqStart, status: 409, errorCategory: 'conflict', retried: isRetry, timings, detail: 'Payment finalizing' });
        return res.status(409).json({
          success: false,
          processing: true,
          message: 'Your payment is currently being confirmed. Please wait a moment.',
          sessionId: existingSession.sessionId,
          razorpayOrderId: existingSession.razorpayOrderId,
        });
      }
      if (existingSession.status === 'created' && existingSession.total === total && existingSession.razorpayOrderId) {
        // Keep address & deliverySlot fresh if customer edited them before retrying
        await PaymentSession.updateOne(
          { _id: existingSession._id, status: 'created' },
          { $set: { address: normalizedAddress, deliverySlot: orderData.deliverySlot || '' } }
        ).catch(() => {});
        logCheckoutEvent({ requestId, sessionId: existingSession.sessionId, attemptKey: idempotencyKey, endpoint: '/api/payments/create-order', durationMs: Date.now() - reqStart, status: 200, errorCategory: 'ok', retried: true, timings, detail: 'Idempotent replay' });
        return res.json({
          success: true,
          idempotentReplay: true,
          requestId,
          sessionId: existingSession.sessionId,
          razorpayOrderId: existingSession.razorpayOrderId,
          amount: existingSession.total,
          razorpayKeyId: keyId,
          razorpayMode: mode,
        });
      }
    }

    const instance = getRazorpayClient();
    const sessionId = `PS-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    const tRzp = Date.now();
    const rzpOrder = await withRazorpayTimeout(
      instance.orders.create({
        amount: Math.round(total * 100),
        currency: 'INR',
        receipt: sessionId,
      }),
      15000
    );
    timings.razorpayMs = Date.now() - tRzp;

    const tSave = Date.now();
    let session;
    let rzpOrderId = rzpOrder.id;
    let replayed = false;
    try {
      session = await PaymentSession.create({
        sessionId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        razorpayOrderId: rzpOrder.id,
        userId: req.user ? req.user.id : null,
        guestInfo: !req.user
          ? {
              email: normalizedAddress.email || null,
              phone: normalizedAddress.phone,
              name: `${normalizedAddress.firstName} ${normalizedAddress.lastName || ''}`.trim(),
            }
          : null,
        items: validatedItems,
        address: normalizedAddress,
        deliverySlot: orderData.deliverySlot || '',
        subtotal,
        discount,
        couponCode,
        deliveryCharge,
        total,
        mode,
        status: 'created',
      });
    } catch (createErr) {
      if (createErr.code === 11000 && idempotencyKey) {
        const raced = await PaymentSession.findOne({ idempotencyKey });
        if (raced && raced.razorpayOrderId) {
          session = raced;
          rzpOrderId = raced.razorpayOrderId;
          replayed = true;
        }
      }
      if (!session) throw createErr;
    }
    timings.dbSaveMs = Date.now() - tSave;

    if (replayed) {
      logCheckoutEvent({ requestId, sessionId: session.sessionId, attemptKey: idempotencyKey, endpoint: '/api/payments/create-order', durationMs: Date.now() - reqStart, status: 200, errorCategory: 'ok', retried: true, timings, detail: 'Concurrent idempotent replay' });
      return res.json({
        success: true,
        idempotentReplay: true,
        requestId,
        sessionId: session.sessionId,
        razorpayOrderId: rzpOrderId,
        amount: session.total,
        razorpayKeyId: keyId,
        razorpayMode: mode,
      });
    }

    logCheckoutEvent({
      requestId,
      sessionId: session.sessionId,
      attemptKey: idempotencyKey,
      endpoint: '/api/payments/create-order',
      durationMs: Date.now() - reqStart,
      status: 200,
      errorCategory: 'ok',
      retried: isRetry,
      timings,
    });

    // IMPORTANT: No Order is created yet. Order is ONLY created after verified payment!
    res.json({
      success: true,
      requestId,
      sessionId: session.sessionId,
      razorpayOrderId: rzpOrderId,
      amount: total,
      razorpayKeyId: keyId,
      razorpayMode: mode,
    });
    } finally {
      if (releaseInFlight) releaseInFlight();
    }
  } catch (err) {
    const formatted = err.statusCode === 504
      ? { statusCode: 504, message: err.message }
      : formatRazorpayError(err);
    const errorCategory = classifyCheckoutError(err, formatted.statusCode);
    logCheckoutEvent({
      requestId,
      attemptKey: idempotencyKey,
      endpoint: '/api/payments/create-order',
      durationMs: Date.now() - reqStart,
      status: formatted.statusCode,
      errorCategory,
      retried: isRetry,
      timings,
      detail: formatted.message,
    });
    res.status(formatted.statusCode).json({
      success: false,
      requestId,
      errorCategory,
      message: formatted.message,
    });
  }
});

// ── FAST DB-ONLY CHECKOUT ATTEMPT STATUS (Safe Retry Guard) ───
router.get('/session-status', optionalAuth, requireDb, async (req, res) => {
  const reqStart = Date.now();
  const requestId = getRequestId(req, res);
  const idempotencyKey = String(req.query.idempotencyKey || '').trim();
  const sessionId = String(req.query.sessionId || '').trim();
  if (!idempotencyKey && !sessionId) {
    return res.status(400).json({ success: false, message: 'idempotencyKey or sessionId is required' });
  }

  try {
    const query = idempotencyKey ? { idempotencyKey } : { sessionId };
    const session = await PaymentSession.findOne(query)
      .select('sessionId idempotencyKey razorpayOrderId total status orderId userId mode')
      .lean();
    if (!session) {
      return res.json({ success: true, found: false, requestId });
    }

    const isOwner = req.user && session.userId && String(session.userId) === String(req.user.id);
    const isAdminUser = req.user && req.user.role === 'admin';
    const idemMatch = Boolean(idempotencyKey && session.idempotencyKey && idempotencyKey === session.idempotencyKey);
    if (!isOwner && !isAdminUser && !idemMatch) {
      return res.status(403).json({ success: false, message: 'Not authorized to view this checkout attempt' });
    }

    let order = null;
    if (session.status === 'paid' && session.orderId) {
      order = await Order.findOne({ orderId: session.orderId }).lean();
    }

    const { keyId, mode } = getRazorpayConfig();
    logCheckoutEvent({
      requestId,
      sessionId: session.sessionId,
      attemptKey: idempotencyKey || sessionId,
      endpoint: '/api/payments/session-status',
      method: 'GET',
      durationMs: Date.now() - reqStart,
      status: 200,
      errorCategory: 'ok',
    });

    res.json({
      success: true,
      found: true,
      requestId,
      sessionId: session.sessionId,
      razorpayOrderId: session.razorpayOrderId,
      amount: session.total,
      status: session.status,
      orderId: session.orderId || null,
      alreadyConfirmed: Boolean(session.status === 'paid' && order),
      order,
      razorpayKeyId: keyId,
      razorpayMode: session.mode || mode,
    });
  } catch (err) {
    const status = err.statusCode || 500;
    logCheckoutEvent({
      requestId,
      attemptKey: idempotencyKey || sessionId,
      endpoint: '/api/payments/session-status',
      method: 'GET',
      durationMs: Date.now() - reqStart,
      status,
      errorCategory: classifyCheckoutError(err, status),
      detail: err.message,
    });
    res.status(status).json({ success: false, requestId, message: err.message });
  }
});

// ── RAZORPAY WEBHOOK (Authoritative Async Confirmation) ───────
router.post('/webhook', async (req, res) => {
  const { webhookSecret } = getRazorpayConfig();
  if (!webhookSecret) {
    return res.status(503).send('Webhook secret not configured');
  }

  const signature = req.headers['x-razorpay-signature'];
  if (!signature) return res.status(400).send('No signature');

  if (!verifyWebhookSignature(req.rawBody || '', signature)) {
    logSecurityEvent({ type: 'webhook_signature_failed', severity: 'critical', req, detail: 'Invalid Razorpay webhook signature' });
    return res.status(400).send('Invalid signature');
  }

  const event = req.body?.event;
  const payment = req.body?.payload?.payment?.entity;
  const orderEntity = req.body?.payload?.order?.entity;
  const rzpOrderId = payment?.order_id || orderEntity?.id;

  const isCapturedPaymentEvent = event === 'payment.captured' && Boolean(rzpOrderId && payment?.id);
  const isOrderPaidEvent =
    event === 'order.paid' &&
    Boolean(rzpOrderId && payment?.id) &&
    String(orderEntity?.status || '').toLowerCase() === 'paid' &&
    String(payment?.status || '').toLowerCase() === 'captured';

  if (isCapturedPaymentEvent || isOrderPaidEvent) {
    const verifiedAmountPaise = payment?.amount ?? orderEntity?.amount_paid;
    const verifiedCurrency = payment?.currency || orderEntity?.currency;
    const txTime = payment.created_at ? new Date(payment.created_at * 1000) : new Date();
    try {
      const existingSession = await PaymentSession.findOne({ razorpayOrderId: rzpOrderId }).lean();
      const prevStatus = existingSession?.status || 'missing';
      const prevRec = existingSession?.reconciliationStatus || 'none';
      const isDelayedOrRecovered = Boolean(
        existingSession && (existingSession.status === 'failed' || existingSession.status === 'expired' || (Date.now() - new Date(existingSession.createdAt).getTime() > 120000))
      );

      const { order, alreadyConfirmed } = await finalizePaidSession({
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: payment.id,
        verifiedAmountPaise,
        verifiedCurrency,
        paymentTimestamp: txTime,
        isRecovered: isDelayedOrRecovered,
        reconciledBy: 'webhook',
        req,
      });

      await recordAuditLog({
        paymentId: payment.id,
        sessionId: existingSession?.sessionId || null,
        razorpayOrderId: rzpOrderId,
        orderId: order?.orderId || null,
        previousStatus: prevStatus,
        newStatus: 'paid',
        previousReconciliationStatus: prevRec,
        newReconciliationStatus: isDelayedOrRecovered ? 'reconciled' : 'none',
        result: alreadyConfirmed ? 'already_confirmed' : 'reconciled',
        trigger: 'webhook',
      });
    } catch (e) {
      if (e.statusCode === 404) {
        // Captured payment with missing internal PaymentSession -> flag for manual investigation!
        await handleOrphanCapturedPayment({
          razorpayOrderId: rzpOrderId,
          razorpayPaymentId: payment.id,
          amountPaise: verifiedAmountPaise,
          currency: verifiedCurrency,
          paymentTimestamp: txTime,
          email: payment.email || null,
          phone: payment.contact || null,
          trigger: 'webhook',
        }).catch(() => {});
        return res.json({ status: 'flagged_for_investigation' });
      }
      if (e.statusCode === 400) {
        await recordAuditLog({
          paymentId: payment.id,
          razorpayOrderId: rzpOrderId,
          result: 'flagged_investigation',
          errorDetails: e.message,
          trigger: 'webhook',
        });
        return res.status(400).send(e.message);
      }
      console.error('Webhook captured error:', e.message);
    }
  } else if (event === 'payment.failed' && rzpOrderId) {
    try {
      const reason = payment.error_description || payment.error_reason || 'Payment failed';
      const updated = await PaymentSession.findOneAndUpdate(
        { razorpayOrderId: rzpOrderId, status: { $in: ['created', 'failed'] }, orderId: null },
        {
          $set: {
            status: 'failed',
            razorpayStatus: 'failed',
            reconciliationStatus: 'failed',
            razorpayPaymentId: payment.id || null,
            paymentTimestamp: payment.created_at ? new Date(payment.created_at * 1000) : new Date(),
            failureReason: reason,
            lastError: reason,
            lastVerifiedAt: new Date(),
          },
        }
      );
      await recordAuditLog({
        paymentId: payment.id || null,
        sessionId: updated?.sessionId || null,
        razorpayOrderId: rzpOrderId,
        previousStatus: updated?.status || 'unknown',
        newStatus: 'failed',
        previousReconciliationStatus: updated?.reconciliationStatus || 'none',
        newReconciliationStatus: 'failed',
        result: 'verified_no_capture',
        errorDetails: reason,
        trigger: 'webhook',
      });
    } catch (e) {
      console.error('Webhook failed-payment error:', e.message);
    }
  }

  res.json({ status: 'ok' });
});

// ── RECONCILE UNCERTAIN PAYMENT (Customer Session) ────────────
router.post('/reconcile-session', optionalAuth, requireDb, async (req, res) => {
  try {
    const { sessionId, razorpayOrderId, idempotencyKey } = req.body || {};
    if (!sessionId && !razorpayOrderId && !idempotencyKey) {
      return res.status(400).json({ success: false, message: 'sessionId, razorpayOrderId, or idempotencyKey is required' });
    }
    const query = sessionId
      ? { sessionId: String(sessionId).trim() }
      : (razorpayOrderId ? { razorpayOrderId: String(razorpayOrderId).trim() } : { idempotencyKey: String(idempotencyKey).trim() });

    const session = await PaymentSession.findOne(query);
    if (!session) return res.status(404).json({ success: false, message: 'Payment session not found' });

    const isOwner = req.user && session.userId && String(session.userId) === String(req.user.id);
    const isAdminUser = req.user && req.user.role === 'admin';
    const idemMatch = idempotencyKey && session.idempotencyKey && String(idempotencyKey).trim() === String(session.idempotencyKey).trim();
    if (!isOwner && !isAdminUser && !idemMatch) {
      return res.status(403).json({ success: false, message: 'Not authorized to reconcile this payment session' });
    }

    if (session.status === 'paid' && session.orderId) {
      const confirmedOrder = await Order.findOne({ orderId: session.orderId });
      return res.json({ success: true, reconciled: false, alreadyConfirmed: true, order: confirmedOrder });
    }

    const result = await reconcileSingleSession(session, {
      trigger: 'customer_reconcile',
      req,
    });
    if (result.order) {
      return res.json({ success: true, reconciled: Boolean(result.reconciled), alreadyConfirmed: true, order: result.order });
    }
    res.json({ success: true, reconciled: false, alreadyConfirmed: false, sessionStatus: result.session?.status || session.status });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// ── RESTRICTED ADMIN PAYMENT-SESSION MONITOR ──────────────────
router.get('/sessions', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const sessions = await PaymentSession.find({}).sort({ createdAt: -1 }).limit(100).lean();
    res.json({ success: true, sessions });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── ADMIN RECONCILIATION MONITOR: SUMMARY & FILTERED TABLE ────
router.get('/reconciliation/summary', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const filter = String(req.query.filter || 'all').toLowerCase();
    const q = String(req.query.q || '').trim().toLowerCase();

    const allSessions = await PaymentSession.find({}).sort({ createdAt: -1 }).limit(300).lean();

    const summary = {
      totalTransactions: allSessions.length,
      capturedPayments: allSessions.filter(s => s.razorpayStatus === 'captured' || s.status === 'paid').length,
      awaitingVerification: allSessions.filter(s => !s.orderId && ['created', 'processing'].includes(s.status) && s.reconciliationStatus !== 'manual_investigation' && s.razorpayStatus !== 'captured').length,
      capturedWithoutOrder: allSessions.filter(s => (s.razorpayStatus === 'captured') && !s.orderId).length,
      failedPayments: allSessions.filter(s => s.status === 'failed' && s.reconciliationStatus !== 'manual_investigation' && s.razorpayStatus !== 'captured').length,
      reconciledPayments: allSessions.filter(s => s.reconciliationStatus === 'reconciled').length,
      manualInvestigation: allSessions.filter(s => s.reconciliationStatus === 'manual_investigation').length,
    };

    let filtered = allSessions;
    if (filter === 'captured') {
      filtered = allSessions.filter(s => s.razorpayStatus === 'captured' || s.status === 'paid');
    } else if (filter === 'pending') {
      filtered = allSessions.filter(s => !s.orderId && ['created', 'processing'].includes(s.status) && s.reconciliationStatus !== 'manual_investigation');
    } else if (filter === 'failed') {
      filtered = allSessions.filter(s => s.status === 'failed' || s.razorpayStatus === 'failed');
    } else if (filter === 'required') {
      filtered = allSessions.filter(s =>
        s.reconciliationStatus === 'required' ||
        s.reconciliationStatus === 'manual_investigation' ||
        (s.razorpayStatus === 'captured' && !s.orderId)
      );
    } else if (filter === 'reconciled') {
      filtered = allSessions.filter(s => s.reconciliationStatus === 'reconciled');
    } else if (filter === 'investigation') {
      filtered = allSessions.filter(s => s.reconciliationStatus === 'manual_investigation');
    }

    if (q) {
      filtered = filtered.filter(s => {
        const hay = [
          s.sessionId,
          s.razorpayPaymentId,
          s.razorpayOrderId,
          s.orderId,
          s.address?.firstName,
          s.address?.lastName,
          s.address?.email,
          s.address?.phone,
          s.guestInfo?.name,
          s.guestInfo?.email,
          s.guestInfo?.phone,
        ].filter(Boolean).join(' ').toLowerCase();
        return hay.includes(q);
      });
    }

    const transactions = filtered.map(s => ({
      sessionId: s.sessionId,
      razorpayPaymentId: s.razorpayPaymentId || null,
      razorpayOrderId: s.razorpayOrderId,
      customerName: `${s.address?.firstName || s.guestInfo?.name || 'Customer'} ${s.address?.lastName || ''}`.trim(),
      customerEmail: s.address?.email || s.guestInfo?.email || '',
      customerPhone: s.address?.phone || s.guestInfo?.phone || '',
      amount: s.total,
      currency: s.currency || 'INR',
      paymentStatus: s.razorpayStatus || (s.status === 'paid' ? 'captured' : s.status),
      sessionStatus: s.status,
      orderId: s.orderId || null,
      paymentTimestamp: s.paymentTimestamp || s.createdAt,
      reconciliationStatus: s.reconciliationStatus || 'none',
      reconciledAt: s.reconciledAt || null,
      reconciledBy: s.reconciledBy || null,
      lastVerifiedAt: s.lastVerifiedAt || null,
      retryCount: s.retryCount || 0,
      lastError: s.lastError || s.failureReason || null,
      needsInvestigationReason: s.needsInvestigationReason || null,
      isOrphanPayment: Boolean(s.isOrphanPayment),
      createdAt: s.createdAt,
    }));

    res.json({ success: true, summary, transactions });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── ADMIN RECONCILIATION AUDIT LOGS ───────────────────────────
router.get('/reconciliation/logs', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const query = {};
    if (req.query.sessionId) query.sessionId = String(req.query.sessionId).trim();
    if (req.query.razorpayOrderId) query.razorpayOrderId = String(req.query.razorpayOrderId).trim();
    const logs = await PaymentAuditLog.find(query).sort({ processedAt: -1 }).limit(100).lean();
    res.json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── ADMIN MANUAL SWEEP TRIGGER ────────────────────────────────
router.post('/reconciliation/run-sweep', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const result = await runReconciliationSweep({ limit: 50, ignoreSchedule: true });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── ADMIN SINGLE TRANSACTION DETAIL & AUDIT HISTORY ───────────
router.get('/reconciliation/:id', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    const session = await PaymentSession.findOne({
      $or: [{ sessionId: id }, { razorpayOrderId: id }, { razorpayPaymentId: id }, { orderId: id }],
    }).lean();
    if (!session) return res.status(404).json({ success: false, message: 'Payment transaction not found' });

    const [logs, order] = await Promise.all([
      PaymentAuditLog.find({
        $or: [{ sessionId: session.sessionId }, { razorpayOrderId: session.razorpayOrderId }],
      }).sort({ processedAt: -1 }).limit(50).lean(),
      session.orderId ? Order.findOne({ orderId: session.orderId }).lean() : Promise.resolve(null),
    ]);

    res.json({ success: true, session, order, logs });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── ADMIN INDEPENDENT RAZORPAY VERIFY (NO BLIND MARK-PAID) ────
router.post('/reconciliation/:id/verify', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    const result = await reconcileSingleSession(id, {
      trigger: 'manual',
      adminUser: req.user,
      req,
      verifyOnly: true,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// ── ADMIN MANUAL RECONCILE (VERIFIES WITH RAZORPAY FIRST) ─────
router.post('/reconciliation/:id/reconcile', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    const result = await reconcileSingleSession(id, {
      trigger: 'manual',
      adminUser: req.user,
      req,
      verifyOnly: false,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// ── RECONCILE UNCERTAIN PAYMENT (Admin legacy alias) ──────────
router.post('/reconcile/:sessionOrOrderId', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const id = String(req.params.sessionOrOrderId || '').trim();
    const result = await reconcileSingleSession(id, {
      trigger: 'manual',
      adminUser: req.user,
      req,
      verifyOnly: false,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

module.exports = router;
