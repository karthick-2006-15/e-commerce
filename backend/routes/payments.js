const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { optionalAuth, auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const Order = require('../models/Order');
const PaymentSession = require('../models/PaymentSession');
const PaymentAuditLog = require('../models/PaymentAuditLog');
const { calculateOrderTotals } = require('../utils/pricing');
const { checkPincodeServiceability, parseItemWeightKg } = require('../services/shiprocket');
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
  formatRazorpayError,
  verifyWebhookSignature,
} = require('../services/razorpay');
const { logSecurityEvent } = require('../services/securityLogger');

function validateAddress(address) {
  if (!address || typeof address !== 'object') return 'Delivery address is required';
  if (!address.firstName || !String(address.firstName).trim()) return 'First name is required';
  const digits = String(address.phone || '').replace(/\D/g, '');
  if (digits.length < 10) return 'Valid 10-digit phone number is required';
  if (!address.email || !String(address.email).includes('@')) return 'Valid email is required';
  if (!address.line1 || !String(address.line1).trim()) return 'Delivery address line 1 is required';
  if (!address.pincode || !/^\d{6}$/.test(String(address.pincode).trim())) return 'Valid 6-digit pincode is required';
  return null;
}

// ── CREATE TEMPORARY PAYMENT SESSION + RAZORPAY ORDER ─────────
router.post('/create-order', optionalAuth, async (req, res) => {
  try {
    const { orderData } = req.body || {};
    if (!orderData || !Array.isArray(orderData.items) || !orderData.items.length) {
      return res.status(400).json({ success: false, message: 'Invalid order data' });
    }
    if (orderData.paymentMethod && String(orderData.paymentMethod).toLowerCase() === 'cod') {
      return res.status(400).json({ success: false, message: 'Cash on Delivery (COD) is not supported. Please pay online via Razorpay.' });
    }

    const addrErr = validateAddress(orderData.address);
    if (addrErr) {
      return res.status(400).json({ success: false, message: addrErr });
    }
    const mongoose = require('mongoose');
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, message: 'Database service temporarily unavailable. Please try again shortly.' });
    }

    const { validatedItems, subtotal, discount, couponCode, deliveryCharge, total } =
      await calculateOrderTotals(orderData.items, orderData.couponCode);

    // Revalidate destination pincode serviceability via Shiprocket if configured
    if (process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD) {
      try {
        const totalWeightKg = Math.max(
          0.2,
          Number(validatedItems.reduce((sum, i) => sum + parseItemWeightKg(i.weight) * (i.qty || 1), 0).toFixed(2))
        );
        const srCheck = await checkPincodeServiceability(orderData.address.pincode, totalWeightKg);
        if (!srCheck.deliveryAvailable) {
          return res.status(400).json({
            success: false,
            message: `Sorry, courier delivery is currently unavailable for pincode ${orderData.address.pincode}.`,
          });
        }
      } catch (srErr) {
        if (srErr.statusCode === 400) {
          return res.status(400).json({ success: false, message: srErr.message });
        }
        console.warn('Shiprocket checkout serviceability check failed:', srErr.message);
      }
    }

    const { keyId, mode } = getRazorpayConfig();
    const idempotencyKey = (orderData.idempotencyKey || req.headers['x-idempotency-key'] || '').toString().trim() || null;

    if (idempotencyKey) {
      const existing = await PaymentSession.findOne({ idempotencyKey });
      if (existing) {
        if (existing.status === 'paid' && existing.orderId) {
          logSecurityEvent({ type: 'duplicate_payment_attempt', severity: 'warning', req, detail: `Duplicate checkout for confirmed order ${existing.orderId}` });
          return res.status(409).json({
            success: false,
            message: 'Order already placed for this checkout session',
            mongoOrderId: existing.orderId,
            sessionId: existing.sessionId,
          });
        }
        if (existing.status === 'created' && existing.total === total && existing.razorpayOrderId) {
          return res.json({
            success: true,
            idempotentReplay: true,
            sessionId: existing.sessionId,
            razorpayOrderId: existing.razorpayOrderId,
            amount: existing.total,
            razorpayKeyId: keyId,
            razorpayMode: mode,
          });
        }
      }
    }

    const instance = getRazorpayClient();
    const sessionId = `PS-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    const rzpOrder = await instance.orders.create({
      amount: Math.round(total * 100),
      currency: 'INR',
      receipt: sessionId,
    });

    let session;
    try {
      session = await PaymentSession.create({
        sessionId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        razorpayOrderId: rzpOrder.id,
        userId: req.user ? req.user.id : null,
        guestInfo: !req.user
          ? {
              email: orderData.address.email,
              phone: orderData.address.phone,
              name: `${orderData.address.firstName} ${orderData.address.lastName || ''}`.trim(),
            }
          : null,
        items: validatedItems,
        address: orderData.address,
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
          return res.json({
            success: true,
            idempotentReplay: true,
            sessionId: raced.sessionId,
            razorpayOrderId: raced.razorpayOrderId,
            amount: raced.total,
            razorpayKeyId: keyId,
            razorpayMode: mode,
          });
        }
      }
      throw createErr;
    }

    // IMPORTANT: No Order is created yet. Order is ONLY created after verified payment!
    res.json({
      success: true,
      sessionId: session.sessionId,
      razorpayOrderId: rzpOrder.id,
      amount: total,
      razorpayKeyId: keyId,
      razorpayMode: mode,
    });
  } catch (err) {
    const formatted = formatRazorpayError(err);
    console.error('Razorpay Order Creation Error:', formatted.message);
    res.status(formatted.statusCode).json({ success: false, message: formatted.message });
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
