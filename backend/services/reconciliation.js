const crypto = require('crypto');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const PaymentSession = require('../models/PaymentSession');
const PaymentAuditLog = require('../models/PaymentAuditLog');
const { getRazorpayClient } = require('./razorpay');
const { finalizePaidSession } = require('./orderFinalizer');
const { sendAdminAlert } = require('./adminPush');

const MAX_RETRIES = Number(process.env.RECONCILIATION_MAX_RETRIES || 6);
const LOCK_TTL_MS = Number(process.env.RECONCILIATION_LOCK_TTL_MS || 120000); // 2 minutes
const BASE_BACKOFF_MS = Number(process.env.RECONCILIATION_BASE_BACKOFF_MS || 60000); // 1 minute
const MAX_BACKOFF_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_INTERVAL_MS = Number(process.env.RECONCILIATION_INTERVAL_MS || 60000);

let _testRazorpayClient = null;
let _workerTimer = null;
const _instanceWorkerId = `worker-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

function setRazorpayClientForTest(mockClient) {
  _testRazorpayClient = mockClient;
}

function getActiveRazorpayClient() {
  return _testRazorpayClient || getRazorpayClient();
}

function sanitizeErrorMessage(err) {
  const raw = typeof err === 'string' ? err : (err?.error?.description || err?.message || 'Unknown error');
  return String(raw)
    .replace(/rzp_(live|test)_[A-Za-z0-9]+/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .slice(0, 500);
}

function computeNextRetryAt(retryCount) {
  const delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, Math.max(0, retryCount - 1)));
  return new Date(Date.now() + delay);
}

async function recordAuditLog({
  paymentId = null,
  sessionId = null,
  razorpayOrderId = null,
  orderId = null,
  previousStatus = null,
  newStatus = null,
  previousReconciliationStatus = null,
  newReconciliationStatus = null,
  result,
  errorDetails = null,
  retryCount = 0,
  trigger = 'automatic',
  adminUser = null,
}) {
  try {
    return await PaymentAuditLog.create({
      paymentId,
      sessionId,
      razorpayOrderId,
      orderId,
      previousStatus,
      newStatus,
      previousReconciliationStatus,
      newReconciliationStatus,
      result,
      errorDetails: errorDetails ? sanitizeErrorMessage(errorDetails) : null,
      retryCount,
      trigger,
      adminId: adminUser?.id || adminUser?._id || null,
      adminEmail: adminUser?.email || null,
      processedAt: new Date(),
    });
  } catch (e) {
    console.error('PaymentAuditLog write error:', e.message);
    return null;
  }
}

/**
 * Record an orphan captured Razorpay payment (no matching PaymentSession or Order)
 * so it is surfaced immediately in the Reconciliation Monitor for manual investigation/refund.
 */
async function handleOrphanCapturedPayment({
  razorpayOrderId,
  razorpayPaymentId,
  amountPaise,
  currency = 'INR',
  paymentTimestamp = null,
  email = null,
  phone = null,
  trigger = 'webhook',
  adminUser = null,
}) {
  const now = new Date();
  const txTime = paymentTimestamp ? new Date(paymentTimestamp) : now;
  const totalInr = Math.round(Number(amountPaise || 0)) / 100;
  const reason = 'Captured Razorpay payment has no matching internal checkout session; flagged for manual investigation or refund.';

  let session = await PaymentSession.findOne({ razorpayOrderId });
  if (!session) {
    try {
      session = await PaymentSession.create({
        sessionId: `ORPHAN-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        razorpayOrderId,
        razorpayPaymentId,
        guestInfo: { name: 'Unknown (Orphan Payment)', email: email || '', phone: phone || '' },
        items: [],
        address: null,
        subtotal: totalInr,
        discount: 0,
        deliveryCharge: 0,
        total: totalInr,
        currency: String(currency || 'INR').toUpperCase(),
        status: 'failed',
        razorpayStatus: 'captured',
        paymentTimestamp: txTime,
        reconciliationStatus: 'manual_investigation',
        needsInvestigationReason: reason,
        lastVerifiedAt: now,
        isOrphanPayment: true,
      });
    } catch (err) {
      if (err.code === 11000) {
        session = await PaymentSession.findOne({ razorpayOrderId });
      } else {
        throw err;
      }
    }
  } else if (!session.orderId) {
    await PaymentSession.updateOne(
      { _id: session._id },
      {
        $set: {
          razorpayPaymentId,
          razorpayStatus: 'captured',
          paymentTimestamp: txTime,
          reconciliationStatus: 'manual_investigation',
          needsInvestigationReason: reason,
          lastVerifiedAt: now,
        },
      }
    );
  }

  await recordAuditLog({
    paymentId: razorpayPaymentId,
    sessionId: session?.sessionId || null,
    razorpayOrderId,
    previousStatus: 'missing',
    newStatus: 'captured',
    previousReconciliationStatus: 'none',
    newReconciliationStatus: 'manual_investigation',
    result: 'flagged_investigation',
    errorDetails: reason,
    trigger,
    adminUser,
  });

  sendAdminAlert({
    type: 'reconciliationAlert',
    title: 'Payment Needs Manual Investigation',
    body: `Captured Razorpay payment ${razorpayPaymentId} (₹${totalInr}) has no matching checkout session.`,
    url: '/admin/#reconciliation',
    tag: `admin-rec-${razorpayPaymentId}`,
  }).catch(() => {});

  return session;
}

/**
 * Independently verify a PaymentSession against Razorpay API and reconcile if captured.
 * Uses MongoDB-backed atomic locking so simultaneous workers, Render restarts, or repeated
 * admin clicks can never double-process the same payment.
 */
async function reconcileSingleSession(sessionIdentifier, {
  trigger = 'automatic',
  adminUser = null,
  req = null,
  verifyOnly = false,
  workerId = _instanceWorkerId,
} = {}) {
  const now = new Date();
  const idStr = typeof sessionIdentifier === 'string'
    ? sessionIdentifier.trim()
    : (sessionIdentifier?.sessionId || sessionIdentifier?.razorpayOrderId || '');

  // 1. Acquire atomic MongoDB lock on the PaymentSession
  const lookupFilter = typeof sessionIdentifier === 'object' && sessionIdentifier?._id
    ? { _id: sessionIdentifier._id }
    : { $or: [{ sessionId: idStr }, { razorpayOrderId: idStr }, { razorpayPaymentId: idStr }, { orderId: idStr }] };

  const lockedSession = await PaymentSession.findOneAndUpdate(
    {
      $and: [
        lookupFilter,
        { $or: [{ lockUntil: null }, { lockUntil: { $lte: now } }] },
      ],
    },
    {
      $set: {
        lockUntil: new Date(now.getTime() + LOCK_TTL_MS),
        lockOwner: workerId,
      },
    },
    { returnDocument: 'after' }
  );

  if (!lockedSession) {
    const existing = await PaymentSession.findOne(lookupFilter).lean();
    if (!existing) {
      const err = new Error('Payment session not found');
      err.statusCode = 404;
      throw err;
    }
    return {
      skipped: true,
      reconciled: false,
      reason: 'locked_by_another_worker',
      session: existing,
    };
  }

  const prevStatus = lockedSession.status;
  const prevRecStatus = lockedSession.reconciliationStatus;

  try {
    // 2. Fast-path: already linked to a confirmed paid order
    if (lockedSession.status === 'paid' && lockedSession.orderId) {
      const confirmedOrder = await Order.findOne({ orderId: lockedSession.orderId });
      if (confirmedOrder && confirmedOrder.status !== 'pending' && confirmedOrder.payment?.status === 'paid') {
        await PaymentSession.updateOne(
          { _id: lockedSession._id },
          { $set: { lastVerifiedAt: now, razorpayStatus: 'captured' } }
        );
        return {
          reconciled: false,
          alreadyConfirmed: true,
          order: confirmedOrder,
          session: lockedSession,
        };
      }
      // GUARD: If the session was already finalized as paid with an orderId,
      // and that Order no longer exists (e.g., manually deleted/archived),
      // NEVER recreate the deleted Order or trigger a duplicate Shiprocket shipment.
      if (!confirmedOrder) {
        const reason = `Order ${lockedSession.orderId} linked to this paid session no longer exists; automatic recreation blocked.`;
        await PaymentSession.updateOne(
          { _id: lockedSession._id },
          {
            $set: {
              reconciliationStatus: 'manual_investigation',
              needsInvestigationReason: reason,
              lastVerifiedAt: now,
            },
          }
        );
        await recordAuditLog({
          paymentId: lockedSession.razorpayPaymentId,
          sessionId: lockedSession.sessionId,
          razorpayOrderId: lockedSession.razorpayOrderId,
          orderId: lockedSession.orderId,
          previousStatus: prevStatus,
          newStatus: lockedSession.status,
          previousReconciliationStatus: prevRecStatus,
          newReconciliationStatus: 'manual_investigation',
          result: 'flagged_investigation',
          errorDetails: reason,
          retryCount: lockedSession.retryCount,
          trigger,
          adminUser,
        });
        return {
          reconciled: false,
          alreadyConfirmed: false,
          flaggedForInvestigation: true,
          reason,
          session: lockedSession,
        };
      }
    }

    // 3. Orphan payment cannot be auto-fulfilled without inventing customer/cart data
    if (lockedSession.isOrphanPayment) {
      await PaymentSession.updateOne(
        { _id: lockedSession._id },
        { $set: { reconciliationStatus: 'manual_investigation', lastVerifiedAt: now } }
      );
      await recordAuditLog({
        paymentId: lockedSession.razorpayPaymentId,
        sessionId: lockedSession.sessionId,
        razorpayOrderId: lockedSession.razorpayOrderId,
        previousStatus: prevStatus,
        newStatus: lockedSession.status,
        previousReconciliationStatus: prevRecStatus,
        newReconciliationStatus: 'manual_investigation',
        result: 'flagged_investigation',
        errorDetails: lockedSession.needsInvestigationReason || 'Orphan payment requires manual investigation',
        retryCount: lockedSession.retryCount,
        trigger,
        adminUser,
      });
      return {
        reconciled: false,
        flaggedForInvestigation: true,
        reason: lockedSession.needsInvestigationReason,
        session: lockedSession,
      };
    }

    // 4. Independently query Razorpay API for authoritative payment state
    const rzp = getActiveRazorpayClient();
    const paymentsRes = await rzp.orders.fetchPayments(lockedSession.razorpayOrderId);
    const items = Array.isArray(paymentsRes?.items) ? paymentsRes.items : [];

    // Sort newest first so we inspect the latest attempt
    const sorted = [...items].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    const capturedPayment = sorted.find(p => p.status === 'captured');
    const authorizedPayment = sorted.find(p => p.status === 'authorized');
    const failedPayment = sorted.find(p => p.status === 'failed');

    // 5a. CAPTURED payment found on Razorpay!
    if (capturedPayment) {
      const txTime = capturedPayment.created_at ? new Date(capturedPayment.created_at * 1000) : now;
      const expectedPaise = Math.round(lockedSession.total * 100);
      const currencyOk = String(capturedPayment.currency || '').toUpperCase() === 'INR';
      const amountOk = Number(capturedPayment.amount) === expectedPaise;
      const hasCartAndAddress = Array.isArray(lockedSession.items) && lockedSession.items.length > 0 && lockedSession.address && lockedSession.address.line1;

      if (!currencyOk || !amountOk || !hasCartAndAddress) {
        const reason = !currencyOk
          ? `Currency mismatch: expected INR, got ${capturedPayment.currency}`
          : (!amountOk
            ? `Amount mismatch: expected ${expectedPaise} paise, got ${capturedPayment.amount} paise`
            : 'Missing cart items or delivery address in internal session');

        const updated = await PaymentSession.findOneAndUpdate(
          { _id: lockedSession._id },
          {
            $set: {
              razorpayPaymentId: capturedPayment.id,
              razorpayStatus: 'captured',
              paymentTimestamp: txTime,
              reconciliationStatus: 'manual_investigation',
              needsInvestigationReason: reason,
              lastError: reason,
              lastVerifiedAt: now,
            },
          },
          { returnDocument: 'after' }
        );

        await recordAuditLog({
          paymentId: capturedPayment.id,
          sessionId: lockedSession.sessionId,
          razorpayOrderId: lockedSession.razorpayOrderId,
          previousStatus: prevStatus,
          newStatus: updated.status,
          previousReconciliationStatus: prevRecStatus,
          newReconciliationStatus: 'manual_investigation',
          result: 'flagged_investigation',
          errorDetails: reason,
          retryCount: lockedSession.retryCount,
          trigger,
          adminUser,
        });

        return {
          reconciled: false,
          flaggedForInvestigation: true,
          reason,
          session: updated,
        };
      }

      // If admin only requested "Verify Payment" (without finalizing), mark as reconciliation required
      if (verifyOnly) {
        const updated = await PaymentSession.findOneAndUpdate(
          { _id: lockedSession._id },
          {
            $set: {
              razorpayPaymentId: capturedPayment.id,
              razorpayStatus: 'captured',
              paymentTimestamp: txTime,
              reconciliationStatus: 'required',
              lastVerifiedAt: now,
              lastError: null,
            },
          },
          { returnDocument: 'after' }
        );
        await recordAuditLog({
          paymentId: capturedPayment.id,
          sessionId: lockedSession.sessionId,
          razorpayOrderId: lockedSession.razorpayOrderId,
          previousStatus: prevStatus,
          newStatus: updated.status,
          previousReconciliationStatus: prevRecStatus,
          newReconciliationStatus: 'required',
          result: 'reconciled',
          errorDetails: 'Verified captured on Razorpay; ready for order recovery',
          retryCount: lockedSession.retryCount,
          trigger,
          adminUser,
        });
        return {
          verified: true,
          captured: true,
          reconciled: false,
          reconciliationRequired: true,
          session: updated,
        };
      }

      // Recover & finalize order atomically
      const reconciledBy = trigger === 'manual' && adminUser
        ? `admin:${adminUser.id || adminUser._id}`
        : trigger;

      const { order, alreadyConfirmed } = await finalizePaidSession({
        razorpayOrderId: lockedSession.razorpayOrderId,
        razorpayPaymentId: capturedPayment.id,
        verifiedAmountPaise: capturedPayment.amount,
        verifiedCurrency: capturedPayment.currency,
        paymentTimestamp: txTime,
        isRecovered: true,
        reconciledBy,
        req,
      });

      const updatedSession = await PaymentSession.findById(lockedSession._id).lean();
      await recordAuditLog({
        paymentId: capturedPayment.id,
        sessionId: lockedSession.sessionId,
        razorpayOrderId: lockedSession.razorpayOrderId,
        orderId: order.orderId,
        previousStatus: prevStatus,
        newStatus: 'paid',
        previousReconciliationStatus: prevRecStatus,
        newReconciliationStatus: 'reconciled',
        result: alreadyConfirmed ? 'already_confirmed' : 'reconciled',
        retryCount: lockedSession.retryCount,
        trigger,
        adminUser,
      });

      return {
        verified: true,
        captured: true,
        reconciled: !alreadyConfirmed,
        alreadyConfirmed,
        order,
        session: updatedSession,
      };
    }

    // 5b. AUTHORIZED but NOT captured -> do NOT confirm order!
    if (authorizedPayment) {
      const nextRetryCount = (lockedSession.retryCount || 0) + 1;
      const updated = await PaymentSession.findOneAndUpdate(
        { _id: lockedSession._id },
        {
          $set: {
            razorpayPaymentId: authorizedPayment.id,
            razorpayStatus: 'authorized',
            paymentTimestamp: authorizedPayment.created_at ? new Date(authorizedPayment.created_at * 1000) : null,
            reconciliationStatus: 'pending',
            retryCount: nextRetryCount,
            nextRetryAt: computeNextRetryAt(nextRetryCount),
            lastVerifiedAt: now,
            lastError: 'Payment is authorized on Razorpay but not yet captured',
          },
        },
        { returnDocument: 'after' }
      );
      await recordAuditLog({
        paymentId: authorizedPayment.id,
        sessionId: lockedSession.sessionId,
        razorpayOrderId: lockedSession.razorpayOrderId,
        previousStatus: prevStatus,
        newStatus: updated.status,
        previousReconciliationStatus: prevRecStatus,
        newReconciliationStatus: 'pending',
        result: 'verified_no_capture',
        errorDetails: 'Authorized but not captured',
        retryCount: nextRetryCount,
        trigger,
        adminUser,
      });
      return { verified: true, captured: false, reconciled: false, razorpayStatus: 'authorized', session: updated };
    }

    // 5c. FAILED payment on Razorpay
    if (failedPayment) {
      const reason = failedPayment.error_description || failedPayment.error_reason || 'Payment failed on Razorpay';
      const updated = await PaymentSession.findOneAndUpdate(
        { _id: lockedSession._id },
        {
          $set: {
            status: 'failed',
            razorpayPaymentId: failedPayment.id,
            razorpayStatus: 'failed',
            paymentTimestamp: failedPayment.created_at ? new Date(failedPayment.created_at * 1000) : null,
            reconciliationStatus: 'failed',
            failureReason: reason,
            lastError: reason,
            lastVerifiedAt: now,
          },
        },
        { returnDocument: 'after' }
      );
      await recordAuditLog({
        paymentId: failedPayment.id,
        sessionId: lockedSession.sessionId,
        razorpayOrderId: lockedSession.razorpayOrderId,
        previousStatus: prevStatus,
        newStatus: 'failed',
        previousReconciliationStatus: prevRecStatus,
        newReconciliationStatus: 'failed',
        result: 'verified_no_capture',
        errorDetails: reason,
        retryCount: lockedSession.retryCount,
        trigger,
        adminUser,
      });
      return { verified: true, captured: false, reconciled: false, razorpayStatus: 'failed', session: updated };
    }

    // 5d. No payment attempt yet (pending/abandoned)
    const nextRetryCount = (lockedSession.retryCount || 0) + 1;
    const isExhausted = nextRetryCount >= MAX_RETRIES;
    const updated = await PaymentSession.findOneAndUpdate(
      { _id: lockedSession._id },
      {
        $set: {
          status: isExhausted ? 'expired' : lockedSession.status,
          razorpayStatus: 'created',
          reconciliationStatus: isExhausted ? 'none' : 'pending',
          retryCount: nextRetryCount,
          nextRetryAt: isExhausted ? null : computeNextRetryAt(nextRetryCount),
          lastVerifiedAt: now,
        },
      },
      { returnDocument: 'after' }
    );
    await recordAuditLog({
      paymentId: null,
      sessionId: lockedSession.sessionId,
      razorpayOrderId: lockedSession.razorpayOrderId,
      previousStatus: prevStatus,
      newStatus: updated.status,
      previousReconciliationStatus: prevRecStatus,
      newReconciliationStatus: updated.reconciliationStatus,
      result: 'verified_no_capture',
      errorDetails: 'No payment captured on Razorpay yet',
      retryCount: nextRetryCount,
      trigger,
      adminUser,
    });
    return { verified: true, captured: false, reconciled: false, razorpayStatus: 'created', session: updated };
  } catch (err) {
    // Temporary Razorpay/network failure -> bounded exponential backoff retry
    const nextRetryCount = (lockedSession.retryCount || 0) + 1;
    const errMsg = sanitizeErrorMessage(err);
    await PaymentSession.updateOne(
      { _id: lockedSession._id },
      {
        $set: {
          retryCount: nextRetryCount,
          nextRetryAt: nextRetryCount < MAX_RETRIES ? computeNextRetryAt(nextRetryCount) : null,
          lastError: errMsg,
          lastVerifiedAt: now,
          ...(nextRetryCount >= MAX_RETRIES ? { reconciliationStatus: 'manual_investigation', needsInvestigationReason: `Reconciliation retries exhausted: ${errMsg}` } : {}),
        },
      }
    ).catch(() => {});

    await recordAuditLog({
      paymentId: lockedSession.razorpayPaymentId,
      sessionId: lockedSession.sessionId,
      razorpayOrderId: lockedSession.razorpayOrderId,
      previousStatus: prevStatus,
      newStatus: lockedSession.status,
      previousReconciliationStatus: prevRecStatus,
      newReconciliationStatus: nextRetryCount >= MAX_RETRIES ? 'manual_investigation' : prevRecStatus,
      result: 'failed',
      errorDetails: errMsg,
      retryCount: nextRetryCount,
      trigger,
      adminUser,
    });

    throw err;
  } finally {
    // Always release distributed lock cleanly
    await PaymentSession.updateOne(
      { _id: lockedSession._id, lockOwner: workerId },
      { $set: { lockUntil: null, lockOwner: null } }
    ).catch(() => {});
  }
}

/**
 * Durable MongoDB-backed sweep of unresolved PaymentSessions and any legacy pending Orders.
 * Safe across Render restarts and concurrent worker instances.
 */
async function runReconciliationSweep({ limit = 25, workerId = _instanceWorkerId, ignoreSchedule = false } = {}) {
  if (mongoose.connection.readyState !== 1) {
    return { processed: 0, reconciled: 0, skipped: 0, failed: 0, dbReady: false };
  }

  const now = new Date();
  const query = {
    orderId: null,
    isOrphanPayment: { $ne: true },
    status: { $in: ['created', 'failed', 'expired'] },
    reconciliationStatus: { $in: ['none', 'pending', 'required'] },
    retryCount: { $lt: MAX_RETRIES },
    $and: [
      { $or: [{ lockUntil: null }, { lockUntil: { $lte: now } }] },
      ...(ignoreSchedule ? [] : [{ $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }] }]),
    ],
  };

  const candidates = await PaymentSession.find(query).sort({ createdAt: 1 }).limit(limit).lean();

  let processed = 0;
  let reconciled = 0;
  let skipped = 0;
  let failed = 0;
  let flagged = 0;

  for (const session of candidates) {
    processed++;
    try {
      const res = await reconcileSingleSession(session, { trigger: 'automatic', workerId });
      if (res.skipped) skipped++;
      else if (res.reconciled) reconciled++;
      else if (res.flaggedForInvestigation) flagged++;
    } catch {
      failed++;
    }
  }

  // Also check any legacy pending Orders that have a razorpay_order_id but no PaymentSession
  const legacyPending = await Order.find({
    status: 'pending',
    'payment.razorpay_order_id': { $exists: true, $ne: null },
  }).sort({ createdAt: -1 }).limit(25).lean();

  for (const legacy of legacyPending) {
    const rzpOrderId = legacy.payment?.razorpay_order_id;
    if (!rzpOrderId) continue;
    const hasSession = await PaymentSession.exists({ razorpayOrderId: rzpOrderId });
    if (hasSession) continue;
    try {
      const rzp = getActiveRazorpayClient();
      const paymentsRes = await rzp.orders.fetchPayments(rzpOrderId);
      const captured = (paymentsRes?.items || []).find(
        p => p.status === 'captured' && String(p.currency || '').toUpperCase() === 'INR' && Number(p.amount) === Math.round((legacy.total || 0) * 100)
      );
      if (captured) {
        processed++;
        await finalizePaidSession({
          razorpayOrderId: rzpOrderId,
          razorpayPaymentId: captured.id,
          verifiedAmountPaise: captured.amount,
          verifiedCurrency: captured.currency,
          paymentTimestamp: captured.created_at ? new Date(captured.created_at * 1000) : now,
          isRecovered: true,
          reconciledBy: 'automatic',
        });
        reconciled++;
      }
    } catch {
      failed++;
    }
  }

  return { processed, reconciled, skipped, failed, flagged, dbReady: true };
}

function startReconciliationWorker(intervalMs = DEFAULT_INTERVAL_MS) {
  if (_workerTimer || process.env.RECONCILIATION_ENABLED === 'false') return;
  const safeInterval = Math.max(15000, Number(intervalMs) || DEFAULT_INTERVAL_MS);
  _workerTimer = setInterval(() => {
    runReconciliationSweep().catch(err => {
      console.error('Background payment reconciliation sweep error:', sanitizeErrorMessage(err));
    });
  }, safeInterval);
  if (_workerTimer.unref) _workerTimer.unref();
  console.log(`🔄 Payment Reconciliation Worker started (interval: ${safeInterval}ms)`);
}

function stopReconciliationWorker() {
  if (_workerTimer) {
    clearInterval(_workerTimer);
    _workerTimer = null;
  }
}

module.exports = {
  MAX_RETRIES,
  setRazorpayClientForTest,
  recordAuditLog,
  handleOrphanCapturedPayment,
  reconcileSingleSession,
  runReconciliationSweep,
  startReconciliationWorker,
  stopReconciliationWorker,
};
