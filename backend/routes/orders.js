const express     = require('express');
const orderRouter = express.Router();
const Order       = require('../models/Order');
const Product     = require('../models/Product');
const Coupon      = require('../models/Coupon');
const Counter     = require('../models/Counter');
const { auth, optionalAuth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { calculateOrderTotals } = require('../utils/pricing');
const { syncOrderToShiprocket } = require('../services/shiprocket');
const { sendOrderStatusPush } = require('../services/push');
const { verifyPaymentSignature, getRazorpayClient } = require('../services/razorpay');
const { logSecurityEvent } = require('../services/securityLogger');

const VALID_STATUSES = ['pending', 'confirmed', 'preparing', 'packed', 'out_for_delivery', 'delivered', 'cancelled'];

const cleanPhone = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

// ── PLACE / VERIFY ORDER ──────────────────────────────────────
orderRouter.post('/', optionalAuth, requireDb, async (req, res) => {
  try {
    const { items, address, payment, deliverySlot, mongoOrderId, couponCode } = req.body;

    // --- VERIFICATION OF EXISTING PENDING ONLINE ORDER ---
    if (mongoOrderId && payment && payment.method === 'online') {
      const order = await Order.findOne({ orderId: mongoOrderId });
      if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

      if (order.userId && (!req.user || (String(order.userId) !== String(req.user.id) && req.user.role !== 'admin'))) {
        return res.status(403).json({ success: false, message: 'Not authorized to verify this order' });
      }

      if (order.status === 'confirmed') {
        logSecurityEvent({ type: 'duplicate_payment_attempt', severity: 'info', req, detail: `Order ${order.orderId} already confirmed` });
        return res.json({ success: true, order, alreadyConfirmed: true });
      }

      if (!order.payment?.razorpay_order_id || order.payment.razorpay_order_id !== payment.razorpay_order_id) {
        logSecurityEvent({ type: 'payment_signature_failed', severity: 'critical', req, detail: `Razorpay order ID mismatch for ${order.orderId}` });
        return res.status(400).json({ success: false, message: 'Razorpay order ID mismatch' });
      }

      if (!verifyPaymentSignature({
        razorpay_order_id: payment.razorpay_order_id,
        razorpay_payment_id: payment.razorpay_payment_id,
        razorpay_signature: payment.razorpay_signature,
      })) {
        logSecurityEvent({ type: 'payment_signature_failed', severity: 'critical', req, detail: `Invalid payment signature for ${order.orderId}` });
        return res.status(400).json({ success: false, message: 'Payment verification failed' });
      }

      const confirmedOrder = await Order.findOneAndUpdate(
        { _id: order._id, status: 'pending', stockDeducted: { $ne: true } },
        {
          $set: {
            status: 'confirmed',
            stockDeducted: true,
            'payment.method': 'online',
            'payment.status': 'captured',
            'payment.razorpay_order_id': payment.razorpay_order_id,
            'payment.razorpay_payment_id': payment.razorpay_payment_id,
            'payment.razorpay_signature': payment.razorpay_signature,
          },
        },
        { returnDocument: 'after' }
      );

      if (!confirmedOrder) {
        const latest = await Order.findById(order._id);
        return res.json({ success: true, order: latest || order, alreadyConfirmed: true });
      }

      // Decrement stock & increment coupon uses once
      for (const item of confirmedOrder.items || []) {
        await Product.findOneAndUpdate(
          { _id: item.id, stock: { $gte: item.qty || 1 } },
          { $inc: { stock: -(item.qty || 1) } }
        );
      }
      if (confirmedOrder.couponCode) {
        await Coupon.findOneAndUpdate({ code: confirmedOrder.couponCode }, { $inc: { uses: 1 } });
      }

      const syncResult = await syncOrderToShiprocket(confirmedOrder.orderId);
      if (!syncResult.synced && syncResult.error) {
        logSecurityEvent({ type: 'shiprocket_sync_failed', severity: 'warning', req, detail: `${confirmedOrder.orderId}: ${syncResult.error}` });
      }
      sendOrderStatusPush(syncResult.order || confirmedOrder).catch(() => {});

      return res.json({ success: true, order: syncResult.order || confirmedOrder });
    }

    // --- DIRECT / COD ORDER ---
    if (!items || !items.length) {
      return res.status(400).json({ success: false, message: 'No items in order' });
    }
    if (!address || !address.firstName || !address.phone || !address.line1 || !address.pincode) {
      return res.status(400).json({ success: false, message: 'Complete delivery address is required' });
    }

    const { validatedItems, subtotal, discount, couponCode: appliedCode, deliveryCharge, total } =
      await calculateOrderTotals(items, couponCode);

    // Atomic stock decrement
    for (const item of validatedItems) {
      const dec = await Product.findOneAndUpdate(
        { _id: item.id, stock: { $gte: item.qty } },
        { $inc: { stock: -item.qty } }
      );
      if (!dec) {
        return res.status(400).json({ success: false, message: `Insufficient stock for ${item.name}` });
      }
    }
    if (appliedCode) {
      await Coupon.findOneAndUpdate({ code: appliedCode }, { $inc: { uses: 1 } });
    }

    const counter = await Counter.findOneAndUpdate(
      { _id: 'orderId' },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    const orderId = `SWM-2024-${String(counter.seq + 125).padStart(5, '0')}`;

    const order = await Order.create({
      orderId,
      userId:            req.user ? req.user.id : null,
      guestInfo:         !req.user ? { email: address.email, phone: address.phone, name: `${address.firstName} ${address.lastName || ''}`.trim() } : null,
      items:             validatedItems,
      address,
      payment:           { method: payment?.method === 'online' ? 'online' : 'cod' },
      deliverySlot:      deliverySlot || '',
      subtotal,
      discount,
      couponCode:        appliedCode,
      deliveryCharge,
      total,
      status:            'confirmed',
      estimatedDelivery: new Date(Date.now() + 4 * 3600000).toISOString(),
    });

    const syncResult = await syncOrderToShiprocket(order.orderId);
    if (!syncResult.synced && syncResult.error) {
      console.error('⚠️ Shiprocket sync failed (saved for retry):', syncResult.error);
    }
    sendOrderStatusPush(syncResult.order || order).catch(() => {});

    res.status(201).json({ success: true, order: syncResult.order || order });
  } catch (err) {
    console.error('Order error:', err);
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// ── MY ORDERS ─────────────────────────────────────────────────
orderRouter.get('/my-orders', auth, requireDb, async (req, res) => {
  try {
    const orders = await Order.find({ userId: req.user.id }).sort({ createdAt: -1 });
    res.json({ success: true, orders });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── ALL ORDERS — Admin ────────────────────────────────────────
orderRouter.get('/all', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const orders = await Order.find({}).sort({ createdAt: -1 });
    res.json({ orders });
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
    }
    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = orderRouter;
