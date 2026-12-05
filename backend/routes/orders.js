const express     = require('express');
const orderRouter = express.Router();
const Order          = require('../models/Order');
const PaymentSession = require('../models/PaymentSession');
const Product        = require('../models/Product');
const { auth, optionalAuth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { finalizePaidSession } = require('../services/orderFinalizer');
const { sendOrderStatusPush } = require('../services/push');
const { sendAdminAlert } = require('../services/adminPush');
const { verifyPaymentSignature, getRazorpayClient } = require('../services/razorpay');
const { logSecurityEvent } = require('../services/securityLogger');

const VALID_STATUSES = ['pending', 'confirmed', 'preparing', 'packed', 'out_for_delivery', 'delivered', 'cancelled'];

const cleanPhone = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

// ── VERIFY RAZORPAY PAYMENT & FINALIZE CONFIRMED ORDER ────────
orderRouter.post('/', optionalAuth, requireDb, async (req, res) => {
  try {
    const { payment, sessionId } = req.body || {};

    if (payment?.method && String(payment.method).toLowerCase() === 'cod') {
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
      return res.status(404).json({ success: false, message: 'Payment session not found' });
    }

    if (session.userId && (!req.user || (String(session.userId) !== String(req.user.id) && req.user.role !== 'admin'))) {
      return res.status(403).json({ success: false, message: 'Not authorized to verify this payment session' });
    }

    if (session.razorpayOrderId !== payment.razorpay_order_id) {
      logSecurityEvent({ type: 'payment_signature_failed', severity: 'critical', req, detail: `Razorpay order ID mismatch for session ${session.sessionId}` });
      return res.status(400).json({ success: false, message: 'Razorpay order ID mismatch' });
    }

    if (!verifyPaymentSignature({
      razorpay_order_id: payment.razorpay_order_id,
      razorpay_payment_id: payment.razorpay_payment_id,
      razorpay_signature: payment.razorpay_signature,
    })) {
      logSecurityEvent({ type: 'payment_signature_failed', severity: 'critical', req, detail: `Invalid payment signature for session ${session.sessionId}` });
      return res.status(400).json({ success: false, message: 'Payment signature verification failed' });
    }

    const { order, alreadyConfirmed } = await finalizePaidSession({
      razorpayOrderId: payment.razorpay_order_id,
      razorpayPaymentId: payment.razorpay_payment_id,
      razorpaySignature: payment.razorpay_signature,
      req,
    });

    return res.json({ success: true, order, alreadyConfirmed });
  } catch (err) {
    console.error('Order verification error:', err);
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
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
    const emailMatch = req.query.email && order.address?.email &&
      String(req.query.email).trim().toLowerCase() === String(order.address.email).trim().toLowerCase();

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

    const order = await Order.findOne({ orderId: req.params.orderId });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const oldStatus = order.status;
    order.status = newStatus;

    // Restore stock when transitioning into cancelled
    if (order.status === 'cancelled' && oldStatus !== 'cancelled') {
      for (const item of order.items || []) {
        await Product.findByIdAndUpdate(item.id, { $inc: { stock: item.qty || 1 } });
      }
    }

    // Process Razorpay Refund if cancelled (with duplicate-refund protection)
    if (
      order.status === 'cancelled' &&
      oldStatus !== 'cancelled' &&
      order.payment?.razorpay_payment_id &&
      order.payment?.refund_status !== 'processed'
    ) {
      try {
        const rzp = getRazorpayClient();
        const refund = await rzp.payments.refund(order.payment.razorpay_payment_id, {
          amount: Math.round(order.total * 100),
        });
        order.payment.refund_id = refund.id;
        order.payment.refund_status = 'processed';
      } catch (err) {
        console.error('Refund failed:', err);
        order.payment.refund_status = 'failed';
        order.payment.refund_error = err.message;
      }
    }

    await order.save();
    if (order.status !== oldStatus) {
      sendOrderStatusPush(order).catch(() => {});
      if (order.status === 'cancelled') {
        sendAdminAlert({
          type: 'orderCancelled',
          title: `Order Cancelled #${order.orderId}`,
          body: `Order #${order.orderId} (₹${order.total}) was cancelled.`,
          url: '/admin/#orders',
          orderIdForDedupe: order.orderId,
          dedupeKey: 'cancelled',
        }).catch(() => {});
      }
    }
    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = orderRouter;
