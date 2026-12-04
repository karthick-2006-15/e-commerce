const express = require('express');
const router = express.Router();
const { optionalAuth, auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const Order = require('../models/Order');
const Product = require('../models/Product');
const Coupon = require('../models/Coupon');
const Counter = require('../models/Counter');
const { calculateOrderTotals } = require('../utils/pricing');
const { syncOrderToShiprocket } = require('../services/shiprocket');
const { sendOrderStatusPush } = require('../services/push');
const {
  getRazorpayConfig,
  getRazorpayClient,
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

router.post('/create-order', optionalAuth, async (req, res) => {
  try {
    const { orderData } = req.body;
    if (!orderData || !Array.isArray(orderData.items) || !orderData.items.length) {
      return res.status(400).json({ success: false, message: 'Invalid order data' });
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

    const { keyId, mode } = getRazorpayConfig();
    const idempotencyKey = (orderData.idempotencyKey || req.headers['x-idempotency-key'] || '').toString().trim() || null;

    if (idempotencyKey) {
      const existing = await Order.findOne({ idempotencyKey });
      if (existing) {
        if (existing.status !== 'pending') {
          logSecurityEvent({ type: 'duplicate_payment_attempt', severity: 'warning', req, detail: `Duplicate checkout for confirmed order ${existing.orderId}` });
          return res.status(409).json({ success: false, message: 'Order already placed for this checkout session', mongoOrderId: existing.orderId });
        }
        if (existing.total === total && existing.payment?.razorpay_order_id) {
          return res.json({
            success: true,
            idempotentReplay: true,
            razorpayOrderId: existing.payment.razorpay_order_id,
            mongoOrderId: existing.orderId,
            amount: existing.total,
            razorpayKeyId: keyId,
            razorpayMode: mode,
          });
        }
      }
    }

    const instance = getRazorpayClient();

    const options = {
      amount: Math.round(total * 100),
      currency: 'INR',
      receipt: 'rcpt_' + Date.now(),
    };
    const rzpOrder = await instance.orders.create(options);

    const counter = await Counter.findOneAndUpdate(
      { _id: 'orderId' },
      { $inc: { seq: 1 } },
      { returnDocument: 'after', upsert: true }
    );
    const orderId = `SWM-2024-${String(counter.seq + 125).padStart(5, '0')}`;

    let order;
    try {
      order = await Order.create({
        orderId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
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
        payment: { method: 'online', mode, razorpay_order_id: rzpOrder.id, status: 'pending' },
        deliverySlot: orderData.deliverySlot || '',
        subtotal,
        discount,
        couponCode,
        deliveryCharge,
        total,
        status: 'pending',
        estimatedDelivery: new Date(Date.now() + 4 * 3600000).toISOString(),
      });
    } catch (createErr) {
      if (createErr.code === 11000 && idempotencyKey) {
        const raced = await Order.findOne({ idempotencyKey });
        if (raced && raced.payment?.razorpay_order_id) {
          return res.json({
            success: true,
            idempotentReplay: true,
            razorpayOrderId: raced.payment.razorpay_order_id,
            mongoOrderId: raced.orderId,
            amount: raced.total,
            razorpayKeyId: keyId,
            razorpayMode: mode,
          });
        }
      }
      throw createErr;
    }

    res.json({
      success: true,
      razorpayOrderId: rzpOrder.id,
      mongoOrderId: order.orderId,
      amount: total,
      razorpayKeyId: keyId,
      razorpayMode: mode,
    });
  } catch (err) {
    console.error('Razorpay Order Creation Error:', err);
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

router.post('/webhook', async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  if (!signature) return res.status(400).send('No signature');

  if (!verifyWebhookSignature(req.rawBody || '', signature)) {
    logSecurityEvent({ type: 'webhook_signature_failed', severity: 'critical', req, detail: 'Invalid Razorpay webhook signature' });
    return res.status(400).send('Invalid signature');
  }

  const event = req.body?.event;
  const payment = req.body?.payload?.payment?.entity;
  const rzpOrderId = payment?.order_id;

  if (event === 'payment.captured' && rzpOrderId) {
    try {
      const existing = await Order.findOne({ 'payment.razorpay_order_id': rzpOrderId });
      if (existing && existing.status === 'pending') {
        if (payment.currency && payment.currency !== 'INR') {
          logSecurityEvent({ type: 'payment_signature_failed', severity: 'critical', req, detail: `Currency mismatch: ${payment.currency}` });
          return res.status(400).send('Currency mismatch');
        }
        if (payment.amount && payment.amount !== Math.round(existing.total * 100)) {
          logSecurityEvent({ type: 'payment_signature_failed', severity: 'critical', req, detail: `Amount mismatch for ${existing.orderId}` });
          return res.status(400).send('Amount mismatch');
        }
        // Atomic transition prevents double stock deduction on concurrent webhooks
        const order = await Order.findOneAndUpdate(
          { _id: existing._id, status: 'pending', stockDeducted: { $ne: true } },
          {
            $set: {
              status: 'confirmed',
              stockDeducted: true,
              'payment.status': 'captured',
              'payment.razorpay_payment_id': payment.id,
            },
          },
          { returnDocument: 'after' }
        );
        if (order) {
          for (const item of order.items || []) {
            await Product.findOneAndUpdate(
              { _id: item.id, stock: { $gte: item.qty || 1 } },
              { $inc: { stock: -(item.qty || 1) } }
            );
          }
          if (order.couponCode) {
            await Coupon.findOneAndUpdate({ code: order.couponCode }, { $inc: { uses: 1 } });
          }
          const sr = await syncOrderToShiprocket(order.orderId);
          if (!sr.synced && sr.error) {
            logSecurityEvent({ type: 'shiprocket_sync_failed', severity: 'warning', req, detail: `${order.orderId}: ${sr.error}` });
          }
          sendOrderStatusPush(order).catch(() => {});
        }
      }
    } catch (e) {
      console.error('Webhook captured error:', e);
    }
  } else if (event === 'payment.failed' && rzpOrderId) {
    try {
      const order = await Order.findOne({ 'payment.razorpay_order_id': rzpOrderId });
      if (order && order.status === 'pending') {
        order.payment = {
          ...order.payment,
          status: 'failed',
          razorpay_payment_id: payment.id || order.payment?.razorpay_payment_id,
          error: payment.error_description || payment.error_reason || 'Payment failed',
        };
        await order.save();
      }
    } catch (e) {
      console.error('Webhook failed-payment error:', e);
    }
  }

  res.json({ status: 'ok' });
});

// ── RECONCILE UNCERTAIN PAYMENT (Admin) ───────────────────────
router.post('/reconcile/:orderId', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const order = await Order.findOne({ orderId: req.params.orderId });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!order.payment?.razorpay_order_id) {
      return res.status(400).json({ success: false, message: 'Order has no Razorpay order ID' });
    }
    if (order.status === 'confirmed' && order.stockDeducted) {
      return res.json({ success: true, reconciled: false, message: 'Order already confirmed', order });
    }

    const rzp = getRazorpayClient();
    const paymentsRes = await rzp.orders.fetchPayments(order.payment.razorpay_order_id);
    const captured = (paymentsRes?.items || []).find(
      p => p.status === 'captured' && p.currency === 'INR' && p.amount === Math.round(order.total * 100)
    );
    if (!captured) {
      return res.json({ success: true, reconciled: false, message: 'No matching captured Razorpay payment found', order });
    }

    const confirmed = await Order.findOneAndUpdate(
      { _id: order._id, status: 'pending', stockDeducted: { $ne: true } },
      {
        $set: {
          status: 'confirmed',
          stockDeducted: true,
          'payment.status': 'captured',
          'payment.razorpay_payment_id': captured.id,
        },
      },
      { returnDocument: 'after' }
    );

    if (confirmed) {
      for (const item of confirmed.items || []) {
        await Product.findOneAndUpdate(
          { _id: item.id, stock: { $gte: item.qty || 1 } },
          { $inc: { stock: -(item.qty || 1) } }
        );
      }
      if (confirmed.couponCode) {
        await Coupon.findOneAndUpdate({ code: confirmed.couponCode }, { $inc: { uses: 1 } });
      }
      await syncOrderToShiprocket(confirmed.orderId);
      sendOrderStatusPush(confirmed).catch(() => {});
    }

    res.json({ success: true, reconciled: true, order: confirmed || order });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
