const Order = require('../models/Order');
const PaymentSession = require('../models/PaymentSession');
const Product = require('../models/Product');
const Coupon = require('../models/Coupon');
const Counter = require('../models/Counter');
const { syncOrderToShiprocket } = require('./shiprocket');
const { sendOrderStatusPush } = require('./push');
const { sendAdminAlert } = require('./adminPush');
const { dispatchOrderEmailAsync } = require('./emailService');
const { logSecurityEvent } = require('./securityLogger');

/**
 * Atomically convert a verified Razorpay PaymentSession into a single confirmed MongoDB Order.
 * Handles normal checkout, webhook confirmation, delayed capture after session expiry,
 * legacy pending orders (updating in-place), and concurrent reconciliation safely.
 */
async function finalizePaidSession({
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature = null,
  verifiedAmountPaise = null,
  verifiedCurrency = null,
  paymentTimestamp = null,
  isRecovered = false,
  reconciledBy = null,
  req = null,
}) {
  if (!razorpayOrderId || !razorpayPaymentId) {
    const err = new Error('Razorpay order ID and payment ID are required');
    err.statusCode = 400;
    throw err;
  }

  const now = new Date();
  const txTime = paymentTimestamp ? new Date(paymentTimestamp) : now;

  // 1. Check if an Order already exists for this payment or Razorpay order
  const existingOrder = await Order.findOne({
    $or: [
      { 'payment.razorpay_payment_id': razorpayPaymentId },
      { 'payment.razorpay_order_id': razorpayOrderId },
    ],
  });

  if (existingOrder) {
    // 1a. Already confirmed/paid -> idempotent fast path
    if (existingOrder.status !== 'pending' && existingOrder.payment?.status === 'paid') {
      await PaymentSession.updateOne(
        { razorpayOrderId, status: { $ne: 'paid' } },
        {
          $set: {
            status: 'paid',
            razorpayStatus: 'captured',
            orderId: existingOrder.orderId,
            razorpayPaymentId,
            paymentTimestamp: existingOrder.paymentTimestamp || txTime,
            reconciliationStatus: isRecovered ? 'reconciled' : 'none',
            lastVerifiedAt: now,
          },
        }
      ).catch(() => {});
      return { order: existingOrder, alreadyConfirmed: true };
    }

    // 1b. Legacy pending order exists -> update in-place instead of creating a duplicate!
    if (verifiedCurrency && String(verifiedCurrency).toUpperCase() !== 'INR') {
      const err = new Error('Payment currency mismatch');
      err.statusCode = 400;
      throw err;
    }
    const expectedPaise = Math.round((existingOrder.total || 0) * 100);
    if (verifiedAmountPaise !== null && verifiedAmountPaise !== undefined && Number(verifiedAmountPaise) !== expectedPaise) {
      const err = new Error('Payment amount mismatch');
      err.statusCode = 400;
      throw err;
    }

    const updatedOrder = await Order.findOneAndUpdate(
      { _id: existingOrder._id, status: 'pending' },
      {
        $set: {
          status: 'confirmed',
          'payment.status': 'paid',
          'payment.method': 'online',
          'payment.razorpay_order_id': razorpayOrderId,
          'payment.razorpay_payment_id': razorpayPaymentId,
          ...(razorpaySignature ? { 'payment.razorpay_signature': razorpaySignature } : {}),
          paymentTimestamp: txTime,
          ...(isRecovered ? { recoveredPayment: true, reconciledAt: now, reconciledBy: reconciledBy || 'automatic' } : {}),
        },
      },
      { returnDocument: 'after' }
    );

    const targetOrder = updatedOrder || (await Order.findById(existingOrder._id));
    if (updatedOrder) {
      // Deduct stock ONCE using atomic guard
      const stockGuard = await Order.findOneAndUpdate(
        { _id: targetOrder._id, stockDeducted: { $ne: true } },
        { $set: { stockDeducted: true } },
        { returnDocument: 'after' }
      );
      if (stockGuard) {
        for (const item of targetOrder.items || []) {
          await Product.findOneAndUpdate(
            { _id: item.id, stock: { $gte: item.qty || 1 } },
            { $inc: { stock: -(item.qty || 1) } }
          ).catch(() => {});
        }
        if (targetOrder.couponCode) {
          await Coupon.findOneAndUpdate({ code: targetOrder.couponCode }, { $inc: { uses: 1 } }).catch(() => {});
        }
      }

      await PaymentSession.updateOne(
        { razorpayOrderId },
        {
          $set: {
            status: 'paid',
            razorpayStatus: 'captured',
            orderId: targetOrder.orderId,
            razorpayPaymentId,
            paymentTimestamp: txTime,
            reconciliationStatus: isRecovered ? 'reconciled' : 'none',
            ...(isRecovered ? { reconciledAt: now, reconciledBy: reconciledBy || 'automatic' } : {}),
            lastVerifiedAt: now,
            failureReason: null,
            lastError: null,
          },
        }
      ).catch(() => {});

      let finalOrd = targetOrder;
      try {
        const sr = await syncOrderToShiprocket(targetOrder.orderId);
        if (sr.order) finalOrd = sr.order;
      } catch (srErr) {
        console.error('Shiprocket sync failed for updated pending order:', srErr.message);
      }
      sendOrderStatusPush(finalOrd).catch(() => {});
      dispatchOrderEmailAsync(finalOrd, 'confirmed');
      return { order: finalOrd, alreadyConfirmed: false };
    }

    return { order: targetOrder, alreadyConfirmed: true };
  }

  // 2. Atomic lock on PaymentSession so only ONE worker/request creates the Order
  //    Allows 'created', 'failed', or 'expired' so payments captured after checkout expiry still recover!
  const claimed = await PaymentSession.findOneAndUpdate(
    {
      razorpayOrderId,
      status: { $in: ['created', 'failed', 'expired'] },
      orderId: null,
      isOrphanPayment: { $ne: true },
    },
    { $set: { status: 'processing', razorpayPaymentId } },
    { returnDocument: 'after' }
  );

  if (!claimed) {
    const session = await PaymentSession.findOne({ razorpayOrderId });
    if (!session) {
      const err = new Error('Payment session not found');
      err.statusCode = 404;
      throw err;
    }
    if (session.isOrphanPayment) {
      const err = new Error('Orphan payment requires manual investigation');
      err.statusCode = 422;
      throw err;
    }
    // Wait briefly if concurrent finalizer is in flight
    for (let i = 0; i < 6; i++) {
      const ord = await Order.findOne({ 'payment.razorpay_order_id': razorpayOrderId });
      if (ord) return { order: ord, alreadyConfirmed: true };
      await new Promise(r => setTimeout(r, 150));
    }
    const latestOrder = session.orderId ? await Order.findOne({ orderId: session.orderId }) : null;
    if (latestOrder) return { order: latestOrder, alreadyConfirmed: true };
    if (session.status === 'paid' && session.orderId) {
      const err = new Error(`Order ${session.orderId} linked to this paid session was removed; automatic recreation is blocked.`);
      err.statusCode = 410;
      throw err;
    }
    const err = new Error('Payment is being processed. Please refresh in a moment.');
    err.statusCode = 409;
    throw err;
  }

  // 3. Independent amount, currency, cart & address verification
  if (!Array.isArray(claimed.items) || !claimed.items.length || !claimed.address || !claimed.address.line1) {
    await PaymentSession.updateOne(
      { _id: claimed._id },
      {
        $set: {
          status: 'failed',
          razorpayStatus: 'captured',
          reconciliationStatus: 'manual_investigation',
          needsInvestigationReason: 'Missing cart items or delivery address in payment session; cannot invent order details.',
          lastVerifiedAt: now,
        },
      }
    );
    const err = new Error('Payment session is missing required cart or delivery details');
    err.statusCode = 422;
    throw err;
  }

  if (verifiedCurrency && String(verifiedCurrency).toUpperCase() !== 'INR') {
    await PaymentSession.updateOne(
      { _id: claimed._id },
      {
        $set: {
          status: 'failed',
          reconciliationStatus: 'manual_investigation',
          needsInvestigationReason: `Currency mismatch: expected INR, got ${verifiedCurrency}`,
          failureReason: `Currency mismatch: ${verifiedCurrency}`,
          lastVerifiedAt: now,
        },
      }
    );
    if (req) logSecurityEvent({ type: 'payment_signature_failed', severity: 'critical', req, detail: `Currency mismatch: ${verifiedCurrency}` });
    const err = new Error('Payment currency mismatch');
    err.statusCode = 400;
    throw err;
  }

  const expectedPaise = Math.round(claimed.total * 100);
  if (verifiedAmountPaise !== null && verifiedAmountPaise !== undefined && Number(verifiedAmountPaise) !== expectedPaise) {
    await PaymentSession.updateOne(
      { _id: claimed._id },
      {
        $set: {
          status: 'failed',
          reconciliationStatus: 'manual_investigation',
          needsInvestigationReason: `Amount mismatch: expected ${expectedPaise} paise, got ${verifiedAmountPaise} paise`,
          failureReason: `Amount mismatch: expected ${expectedPaise}, got ${verifiedAmountPaise}`,
          lastVerifiedAt: now,
        },
      }
    );
    if (req) logSecurityEvent({ type: 'payment_signature_failed', severity: 'critical', req, detail: `Amount mismatch for session ${claimed.sessionId}` });
    const err = new Error('Payment amount mismatch');
    err.statusCode = 400;
    throw err;
  }

  // 4. Create the confirmed Order in MongoDB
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
      ...(claimed.idempotencyKey ? { idempotencyKey: claimed.idempotencyKey } : {}),
      stockDeducted: true,
      userId: claimed.userId || null,
      guestInfo: claimed.guestInfo || null,
      items: claimed.items,
      address: claimed.address,
      payment: {
        method: 'online',
        status: 'paid',
        mode: claimed.mode || 'test',
        sessionId: claimed.sessionId,
        razorpay_order_id: razorpayOrderId,
        razorpay_payment_id: razorpayPaymentId,
        ...(razorpaySignature ? { razorpay_signature: razorpaySignature } : {}),
      },
      deliverySlot: claimed.deliverySlot || '',
      subtotal: claimed.subtotal,
      discount: claimed.discount || 0,
      couponCode: claimed.couponCode || null,
      deliveryCharge: claimed.deliveryCharge,
      total: claimed.total,
      status: 'confirmed',
      paymentTimestamp: txTime,
      recoveredPayment: Boolean(isRecovered),
      reconciledAt: isRecovered ? now : null,
      reconciledBy: isRecovered ? (reconciledBy || 'automatic') : null,
    });
  } catch (createErr) {
    if (createErr.code === 11000) {
      const raced = await Order.findOne({
        $or: [
          { 'payment.razorpay_payment_id': razorpayPaymentId },
          { 'payment.razorpay_order_id': razorpayOrderId },
        ],
      });
      if (raced) {
        await PaymentSession.updateOne(
          { _id: claimed._id },
          {
            $set: {
              status: 'paid',
              razorpayStatus: 'captured',
              orderId: raced.orderId,
              razorpayPaymentId,
              paymentTimestamp: raced.paymentTimestamp || txTime,
              reconciliationStatus: isRecovered ? 'reconciled' : 'none',
              lastVerifiedAt: now,
            },
          }
        ).catch(() => {});
        return { order: raced, alreadyConfirmed: true };
      }
    }
    await PaymentSession.updateOne(
      { _id: claimed._id },
      { $set: { status: 'created', failureReason: createErr.message, lastError: createErr.message } }
    ).catch(() => {});
    throw createErr;
  }

  // 5. Mark session as paid and linked to confirmed Order
  await PaymentSession.updateOne(
    { _id: claimed._id },
    {
      $set: {
        status: 'paid',
        razorpayStatus: 'captured',
        orderId: order.orderId,
        razorpayPaymentId,
        paymentTimestamp: txTime,
        reconciliationStatus: isRecovered ? 'reconciled' : 'none',
        reconciledAt: isRecovered ? now : null,
        reconciledBy: isRecovered ? (reconciledBy || 'automatic') : null,
        lastVerifiedAt: now,
        failureReason: null,
        lastError: null,
        needsInvestigationReason: null,
      },
    }
  );

  // 6. Deduct stock & increment coupon uses ONCE + check low stock
  for (const item of order.items || []) {
    const updatedProd = await Product.findOneAndUpdate(
      { _id: item.id, stock: { $gte: item.qty || 1 } },
      { $inc: { stock: -(item.qty || 1) } },
      { returnDocument: 'after' }
    ).catch(() => null);
    if (updatedProd && typeof updatedProd.stock === 'number' && updatedProd.stock <= 5) {
      sendAdminAlert({
        type: 'lowStock',
        title: 'Low Stock Alert',
        body: `${updatedProd.name} has only ${updatedProd.stock} unit(s) left in stock.`,
        url: '/admin/#products',
        tag: `admin-low-stock-${updatedProd._id}`,
      }).catch(() => {});
    }
  }
  if (order.couponCode) {
    await Coupon.findOneAndUpdate(
      { code: order.couponCode, $expr: { $lt: ['$uses', '$maxUses'] } },
      { $inc: { uses: 1 } }
    ).catch(() => {});
  }

  // 7. Trigger Shiprocket synchronization (non-fatal: paid order is preserved even if Shiprocket is down;
  //    test-mode payment orders are automatically skipped inside syncOrderToShiprocket).
  //    In production, bound inline wait to 6s so a sluggish Shiprocket API never causes POST /api/orders to time out;
  //    sync continues cleanly in the background and persists shipment info to MongoDB.
  let finalOrder = order;
  try {
    const syncPromise = syncOrderToShiprocket(order.orderId)
      .then((sr) => {
        if (!sr.skipped && !sr.synced && sr.error) {
          if (req) logSecurityEvent({ type: 'shiprocket_sync_failed', severity: 'warning', req, detail: `${order.orderId}: ${sr.error}` });
          sendAdminAlert({
            type: 'shiprocketFailure',
            title: 'Shiprocket Sync Failed',
            body: `Order #${order.orderId} (₹${order.total}) paid, but Shiprocket sync failed: ${sr.error}`,
            url: '/admin/#orders',
            orderIdForDedupe: order.orderId,
            dedupeKey: 'sr_fail',
          }).catch(() => {});
        }
        return sr;
      })
      .catch((srErr) => {
        console.error('Shiprocket post-payment sync failed (paid order preserved):', srErr.message);
        return null;
      });

    if (process.env.NODE_ENV === 'test') {
      const sr = await syncPromise;
      if (sr && sr.order) finalOrder = sr.order;
    } else {
      let softTimer;
      const sr = await Promise.race([
        syncPromise,
        new Promise(resolve => {
          softTimer = setTimeout(() => resolve(null), 6000);
          if (softTimer.unref) softTimer.unref();
        }),
      ]).finally(() => clearTimeout(softTimer));
      if (sr && sr.order) finalOrder = sr.order;
    }
  } catch (srErr) {
    console.error('Shiprocket post-payment sync failed (paid order preserved):', srErr.message);
  }

  // 8. Trigger deduplicated customer & admin confirmation notifications ONLY after confirmed order persistence
  sendOrderStatusPush(finalOrder).catch(() => {});
  dispatchOrderEmailAsync(finalOrder, 'confirmed');
  const custName = `${finalOrder.address?.firstName || finalOrder.guestInfo?.name || 'Customer'} ${finalOrder.address?.lastName || ''}`.trim();
  const itemSummary = (finalOrder.items || []).map(i => `${i.name} (${i.weight || '250g'} ×${i.qty})`).join(', ');
  sendAdminAlert({
    type: isRecovered ? 'reconciliationAlert' : 'newOrder',
    title: isRecovered ? `Recovered Paid Order #${finalOrder.orderId}` : `New Paid Order #${finalOrder.orderId}`,
    body: `${custName} · ₹${finalOrder.total} · ${itemSummary}`.slice(0, 180),
    url: '/admin/#orders',
    tag: `admin-order-${finalOrder.orderId}`,
    orderIdForDedupe: finalOrder.orderId,
    dedupeKey: 'new_order',
  }).catch(() => {});

  return { order: finalOrder, alreadyConfirmed: false };
}

module.exports = { finalizePaidSession };
