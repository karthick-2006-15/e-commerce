const express = require('express');
const router = express.Router();
const Razorpay = require('razorpay');
const { optionalAuth } = require('../middleware/auth');
const crypto = require('crypto');
const Order = require('../models/Order');
const Product = require('../models/Product');
const Coupon = require('../models/Coupon');
const Counter = require('../models/Counter');
const { calculateOrderTotals } = require('../utils/pricing');
const { syncOrderToShiprocket } = require('../services/shiprocket');
const { sendOrderStatusPush } = require('../services/push');

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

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

    const { validatedItems, subtotal, discount, couponCode, deliveryCharge, total } =
      await calculateOrderTotals(orderData.items, orderData.couponCode);

    const instance = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });

    const options = {
      amount: Math.round(total * 100),
      currency: 'INR',
      receipt: 'rcpt_' + Date.now(),
    };
    const rzpOrder = await instance.orders.create(options);

    const counter = await Counter.findOneAndUpdate(
      { _id: 'orderId' },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    const orderId = `SWM-2024-${String(counter.seq + 125).padStart(5, '0')}`;

    const order = await Order.create({
      orderId,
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
      payment: { method: 'online', razorpay_order_id: rzpOrder.id },
      deliverySlot: orderData.deliverySlot || '',
      subtotal,
      discount,
      couponCode,
      deliveryCharge,
      total,
      status: 'pending',
      estimatedDelivery: new Date(Date.now() + 4 * 3600000).toISOString(),
    });

    res.json({
      success: true,
      razorpayOrderId: rzpOrder.id,
      mongoOrderId: order.orderId,
      amount: total,
      razorpayKeyId: (process.env.RAZORPAY_KEY_ID || '').trim(),
    });
  } catch (err) {
    console.error('Razorpay Order Creation Error:', err);
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

router.post('/webhook', async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;
  const signature = req.headers['x-razorpay-signature'];
  if (!signature || !secret) return res.status(400).send('No signature');

  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(req.rawBody || '')
    .digest('hex');

  if (!safeTimingEqual(expectedSignature, signature)) {
    return res.status(400).send('Invalid signature');
  }

  const event = req.body?.event;
  if (event === 'payment.captured') {
    const payment = req.body.payload?.payment?.entity;
    const rzpOrderId = payment?.order_id;
    if (rzpOrderId) {
      try {
        const order = await Order.findOne({ 'payment.razorpay_order_id': rzpOrderId });
        if (order && order.status === 'pending') {
          if (payment.amount && payment.amount !== Math.round(order.total * 100)) {
            console.error(`Webhook amount mismatch for ${order.orderId}: expected ${Math.round(order.total * 100)}, got ${payment.amount}`);
            return res.status(400).send('Amount mismatch');
          }
          order.status = 'confirmed';
          order.payment = {
            ...order.payment,
            razorpay_payment_id: payment.id,
          };
          await order.save();

          for (const item of order.items || []) {
            await Product.findOneAndUpdate(
              { _id: item.id, stock: { $gte: item.qty || 1 } },
              { $inc: { stock: -(item.qty || 1) } }
            );
          }
          if (order.couponCode) {
            await Coupon.findOneAndUpdate({ code: order.couponCode }, { $inc: { uses: 1 } });
          }
          await syncOrderToShiprocket(order.orderId);
          sendOrderStatusPush(order).catch(() => {});
        }
      } catch (e) {
        console.error('Webhook error:', e);
      }
    }
  }

  res.json({ status: 'ok' });
});

module.exports = router;
