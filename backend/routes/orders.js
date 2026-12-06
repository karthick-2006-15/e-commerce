const express     = require('express');
const mongoose    = require('mongoose');
const orderRouter = express.Router();
const Order          = require('../models/Order');
const PaymentSession = require('../models/PaymentSession');
const Product        = require('../models/Product');
const { auth, optionalAuth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { finalizePaidSession } = require('../services/orderFinalizer');
const { sendOrderStatusPush } = require('../services/push');
const { sendAdminAlert } = require('../services/adminPush');
const { dispatchOrderEmailAsync } = require('../services/emailService');
const { verifyPaymentSignature, getRazorpayClient } = require('../services/razorpay');
const { logSecurityEvent } = require('../services/securityLogger');
const { getRequestId, classifyCheckoutError, logCheckoutEvent } = require('../utils/checkoutLogger');

const VALID_STATUSES = ['pending', 'confirmed', 'preparing', 'packed', 'shipped', 'out_for_delivery', 'delivered', 'cancelled'];

const cleanPhone = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

// ── VERIFY RAZORPAY PAYMENT & FINALIZE CONFIRMED ORDER ────────
orderRouter.post('/', optionalAuth, requireDb, async (req, res) => {
  const reqStart = Date.now();
  const requestId = getRequestId(req, res);
  const { payment, sessionId } = req.body || {};
  const isRetry = String(req.headers['x-checkout-retry'] || '').toLowerCase() === 'true';

  try {
    if (payment?.method && String(payment.method).toLowerCase() === 'cod') {
      logCheckoutEvent({ requestId, sessionId, endpoint: '/api/orders', durationMs: Date.now() - reqStart, status: 400, errorCategory: 'validation', retried: isRetry, detail: 'COD rejected' });
      return res.status(400).json({
        success: false,
        message: 'Cash on Delivery (COD) is not supported. Please complete payment using Razorpay.',
      });
    }

    if (
      !payment ||
      payment.method !== 'online' ||
      !payment.razorpay_order_id ||
      !payment.razorpay_payment_id ||
      !payment.razorpay_signature
    ) {
      logCheckoutEvent({ requestId, sessionId, endpoint: '/api/orders', durationMs: Date.now() - reqStart, status: 400, errorCategory: 'validation', retried: isRetry, detail: 'Missing payment fields' });
      return res.status(400).json({
        success: false,
        message: 'Verified Razorpay payment details are required to confirm an order.',
      });
    }

    const sessionQuery = sessionId
      ? { sessionId: String(sessionId).trim() }
      : { razorpayOrderId: String(payment.razorpay_order_id).trim() };
    const session = await PaymentSession.findOne(sessionQuery);
    if (!session) {
      logCheckoutEvent({ requestId, sessionId, endpoint: '/api/orders', durationMs: Date.now() - reqStart, status: 404, errorCategory: 'validation', retried: isRetry, detail: 'Payment session not found' });
      return res.status(404).json({ success: false, message: 'Payment session not found' });
    }

    if (session.userId && (!req.user || (String(session.userId) !== String(req.user.id) && req.user.role !== 'admin'))) {
      logCheckoutEvent({ requestId, sessionId: session.sessionId, endpoint: '/api/orders', durationMs: Date.now() - reqStart, status: 403, errorCategory: 'auth', retried: isRetry, detail: 'Session owner mismatch' });
      return res.status(403).json({ success: false, message: 'Not authorized to verify this payment session' });
    }

    if (session.razorpayOrderId !== payment.razorpay_order_id) {
      logSecurityEvent({ type: 'payment_signature_failed', severity: 'critical', req, detail: `Razorpay order ID mismatch for session ${session.sessionId}` });
      logCheckoutEvent({ requestId, sessionId: session.sessionId, endpoint: '/api/orders', durationMs: Date.now() - reqStart, status: 400, errorCategory: 'validation', retried: isRetry, detail: 'Razorpay order ID mismatch' });
      return res.status(400).json({ success: false, message: 'Razorpay order ID mismatch' });
    }

    if (!verifyPaymentSignature({
      razorpay_order_id: payment.razorpay_order_id,
      razorpay_payment_id: payment.razorpay_payment_id,
      razorpay_signature: payment.razorpay_signature,
    })) {
      logSecurityEvent({ type: 'payment_signature_failed', severity: 'critical', req, detail: `Invalid payment signature for session ${session.sessionId}` });
      logCheckoutEvent({ requestId, sessionId: session.sessionId, endpoint: '/api/orders', durationMs: Date.now() - reqStart, status: 400, errorCategory: 'razorpay', retried: isRetry, detail: 'Signature verification failed' });
      return res.status(400).json({ success: false, message: 'Payment signature verification failed' });
    }

    const { order, alreadyConfirmed } = await finalizePaidSession({
      razorpayOrderId: payment.razorpay_order_id,
      razorpayPaymentId: payment.razorpay_payment_id,
      razorpaySignature: payment.razorpay_signature,
      req,
    });

    logCheckoutEvent({
      requestId,
      sessionId: session.sessionId,
      attemptKey: session.idempotencyKey,
      endpoint: '/api/orders',
      durationMs: Date.now() - reqStart,
      status: 200,
      errorCategory: 'ok',
      retried: isRetry || alreadyConfirmed,
      detail: alreadyConfirmed ? 'Already confirmed' : `Order ${order.orderId} finalized`,
    });

    return res.json({ success: true, requestId, order, alreadyConfirmed });
  } catch (err) {
    const status = err.statusCode || 500;
    logCheckoutEvent({
      requestId,
      sessionId,
      endpoint: '/api/orders',
      durationMs: Date.now() - reqStart,
      status,
      errorCategory: classifyCheckoutError(err, status),
      retried: isRetry,
      detail: err.message,
    });
    console.error('Order verification error:', err);
    res.status(status).json({ success: false, requestId, message: err.message });
  }
});

function sanitizeOrderListItem(o) {
  if (!o || !Array.isArray(o.items)) return o;
  return {
    ...o,
    items: o.items.map(i => (
      typeof i.image === 'string' && i.image.startsWith('data:image/')
        ? { ...i, image: '' }
        : i
    )),
  };
}

// ── MY ORDERS (Confirmed / Paid Orders Only, Paginated) ───────
orderRouter.get('/my-orders', auth, requireDb, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;
    const filter = { userId: req.user.id, status: { $ne: 'pending' } };

    const [rawOrders, total] = await Promise.all([
      Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Order.countDocuments(filter),
    ]);
    const orders = rawOrders.map(sanitizeOrderListItem);
    res.json({
      success: true,
      orders,
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── ALL ORDERS — Admin (Confirmed / Paid Orders Only, Paginated) ──
orderRouter.get('/all', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;
    const filter = { status: { $ne: 'pending' } };

    const [rawOrders, total] = await Promise.all([
      Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Order.countDocuments(filter),
    ]);
    const orders = rawOrders.map(sanitizeOrderListItem);
    res.json({
      orders,
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── TRACK ORDER (IDOR-protected) ──────────────────────────────
orderRouter.get('/:orderId', optionalAuth, async (req, res) => {
  try {
    const order = await Order.findOne({ orderId: req.params.orderId });
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const isOwner = req.user && order.userId && String(order.userId) === String(req.user.id);
    const isAdminUser = req.user && req.user.role === 'admin';
    const phoneMatch = req.query.phone && order.address?.phone &&
      cleanPhone(req.query.phone) === cleanPhone(order.address.phone);
    const reqEmail = String(req.query.email || '').trim().toLowerCase();
    const orderEmail = String(order.address?.email || '').trim().toLowerCase();
    const emailMatch = Boolean(reqEmail && orderEmail && reqEmail === orderEmail);

    if (!isOwner && !isAdminUser && !phoneMatch && !emailMatch) {
      return res.status(403).json({ success: false, message: 'Not authorized to view this order' });
    }

    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── UPDATE STATUS — Admin ─────────────────────────────────────
orderRouter.put('/:orderId', auth, isAdmin, async (req, res) => {
  try {
    const newStatus = req.body.status;
    if (!VALID_STATUSES.includes(newStatus)) {
      return res.status(400).json({ success: false, message: `Invalid status. Allowed: ${VALID_STATUSES.join(', ')}` });
    }

    const existing = await Order.findOne({ orderId: req.params.orderId });
    if (!existing) return res.status(404).json({ success: false, message: 'Order not found' });

    const oldStatus = existing.status;

    // Atomic single-winner cancellation: prevents concurrent double stock restoration & double refunds
    if (newStatus === 'cancelled') {
      const claimed = await Order.findOneAndUpdate(
        {
          orderId: req.params.orderId,
          status: { $ne: 'cancelled' },
          stockRestored: { $ne: true },
        },
        { $set: { status: 'cancelled', stockRestored: true } },
        { returnDocument: 'after' }
      );
      if (!claimed) {
        const latest = await Order.findOne({ orderId: req.params.orderId });
        return res.json({ success: true, order: latest || existing, alreadyCancelled: true });
      }

      for (const item of claimed.items || []) {
        if (item.id && mongoose.Types.ObjectId.isValid(String(item.id))) {
          await Product.findByIdAndUpdate(item.id, { $inc: { stock: item.qty || 1 } });
        }
      }

      if (claimed.payment?.razorpay_payment_id && claimed.payment?.refund_status !== 'processed') {
        try {
          const rzp = getRazorpayClient();
          const refund = await rzp.payments.refund(claimed.payment.razorpay_payment_id, {
            amount: Math.round(claimed.total * 100),
          });
          claimed.payment.refund_id = refund.id;
          claimed.payment.refund_status = 'processed';
        } catch (err) {
          console.error('Refund failed:', err);
          claimed.payment.refund_status = 'failed';
          claimed.payment.refund_error = err.message;
        }
        claimed.markModified('payment');
        await claimed.save();
      }

      sendOrderStatusPush(claimed).catch(() => {});
      dispatchOrderEmailAsync(claimed, 'cancelled');
      sendAdminAlert({
        type: 'orderCancelled',
        title: `Order Cancelled #${claimed.orderId}`,
        body: `Order #${claimed.orderId} (₹${claimed.total}) was cancelled.`,
        url: '/admin/#orders',
        orderIdForDedupe: claimed.orderId,
        dedupeKey: 'cancelled',
      }).catch(() => {});

      return res.json({ success: true, order: claimed });
    }

    existing.status = newStatus;
    await existing.save();
    if (existing.status !== oldStatus) {
      sendOrderStatusPush(existing).catch(() => {});
      dispatchOrderEmailAsync(existing);
    }
    res.json({ success: true, order: existing });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = orderRouter;
