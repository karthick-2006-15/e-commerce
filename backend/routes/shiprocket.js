const express = require('express');
const router  = express.Router();
const axios   = require('axios');
const crypto  = require('crypto');
const Order   = require('../models/Order');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { trackingLimiter } = require('../middleware/rateLimiters');
const AWB_RE = /^[A-Za-z0-9_-]{4,40}$/;
const {
  SHIPROCKET_BASE,
  getSRToken,
  syncOrderToShiprocket,
  refreshOrderShipmentStatus,
  mapShiprocketStatusToOrderStatus,
  checkPincodeServiceability,
} = require('../services/shiprocket');
const { sendOrderStatusPush } = require('../services/push');
const { sendAdminAlert } = require('../services/adminPush');
const { dispatchOrderEmailAsync } = require('../services/emailService');

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ── POST /api/shiprocket/check-delivery ──────────────────────
router.post('/check-delivery', async (req, res) => {
  const { pincode, weight = 0.5 } = req.body || {};
  if (!pincode || !/^\d{6}$/.test(String(pincode).trim())) {
    return res.status(400).json({ success: false, message: 'Valid 6-digit pincode is required' });
  }

  try {
    const result = await checkPincodeServiceability(pincode, weight);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Shiprocket check-delivery error:', err.response?.data || err.message);
    res.status(err.statusCode || 502).json({
      success: false,
      deliveryAvailable: null,
      message: 'Could not verify courier serviceability right now. Please try again shortly.',
    });
  }
});

// ── GET /api/shiprocket/serviceability?pincode=XXXXXX ────────
router.get('/serviceability', async (req, res) => {
  const { pincode, weight = 0.5 } = req.query || {};
  if (!pincode || !/^\d{6}$/.test(String(pincode).trim())) {
    return res.status(400).json({ success: false, message: 'Valid 6-digit pincode is required' });
  }

  try {
    const result = await checkPincodeServiceability(pincode, weight);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Shiprocket serviceability error:', err.response?.data || err.message);
    res.status(err.statusCode || 502).json({
      success: false,
      deliveryAvailable: null,
      message: 'Could not verify courier serviceability right now. Please try again shortly.',
    });
  }
});

// ── GET /api/shiprocket/pickup-locations (Admin) ─────────────
router.get('/pickup-locations', auth, isAdmin, async (req, res) => {
  try {
    const token = await getSRToken();
    const r = await axios.get(`${SHIPROCKET_BASE}/settings/company/pickup`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    res.json({ success: true, locations: r.data?.data?.shipping_address || [] });
  } catch (err) {
    res.status(502).json({ success: false, message: err.message });
  }
});

// ── POST /api/shiprocket/sync/:orderId (Admin) ───────────────
router.post('/sync/:orderId', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const result = await syncOrderToShiprocket(req.params.orderId, { force: Boolean(req.body?.force) });
    if (!result.synced && !result.skipped) {
      return res.status(502).json({ success: false, message: result.error, order: result.order });
    }
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// ── POST /api/shiprocket/retry-failed (Admin) ────────────────
router.post('/retry-failed', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const eligible = await Order.find({
      status: { $nin: ['pending', 'cancelled'] },
      'payment.status': 'paid',
      'payment.mode': { $ne: 'test' },
      shiprocketOrderId: null,
      shiprocketShipmentId: null,
      shiprocketSyncStatus: { $in: ['failed', 'pending'] },
    }).sort({ createdAt: -1 }).limit(25);

    const results = [];
    for (const ord of eligible) {
      const r = await syncOrderToShiprocket(ord.orderId);
      results.push({
        orderId: ord.orderId,
        synced: r.synced,
        error: r.error || null,
        shiprocketOrderId: r.order?.shiprocketOrderId || null,
      });
    }
    res.json({
      success: true,
      attempted: eligible.length,
      succeeded: results.filter(x => x.synced).length,
      failed: results.filter(x => !x.synced).length,
      results,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── POST /api/shiprocket/refresh/:orderId (Admin) ────────────
router.post('/refresh/:orderId', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const order = await refreshOrderShipmentStatus(req.params.orderId);
    res.json({ success: true, order });
  } catch (err) {
    res.status(err.statusCode || 502).json({ success: false, message: err.message });
  }
});

// ── POST /api/shiprocket/create-order (Admin, legacy alias) ──
router.post('/create-order', auth, isAdmin, requireDb, async (req, res) => {
  const { order } = req.body;
  if (!order?.orderId) return res.status(400).json({ success: false, message: 'Order object is required' });

  try {
    const result = await syncOrderToShiprocket(order.orderId);
    if (!result.synced) {
      return res.status(502).json({ success: false, message: result.error || result.reason, order: result.order });
    }
    res.json({
      success:     true,
      shipmentId:  result.order.shiprocketShipmentId,
      orderId:     result.order.shiprocketOrderId,
      awb:         result.order.awbCode,
      courierName: result.order.courierName,
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// ── GET /api/shiprocket/track/:awb ───────────────────────────
router.get('/track/:awb', trackingLimiter, async (req, res) => {
  const cleanAwb = String(req.params.awb || '').trim();
  if (!AWB_RE.test(cleanAwb)) {
    return res.status(400).json({ success: false, message: 'Invalid AWB tracking number format' });
  }

  try {
    const token = await getSRToken();
    const r = await axios.get(`${SHIPROCKET_BASE}/courier/track/awb/${encodeURIComponent(cleanAwb)}`, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 8000,
    });
    const t = r.data?.tracking_data;
    res.json({
      success:       true,
      awb:           cleanAwb,
      currentStatus: t?.shipment_track?.[0]?.current_status || 'Unknown',
      estimatedDate: t?.shipment_track?.[0]?.etd            || null,
      history:       t?.shipment_track_activities            || [],
    });
  } catch (err) {
    console.error('Shiprocket track error:', err.response?.data || err.message);
    res.status(502).json({ success: false, message: err.message });
  }
});

// ── POST /api/shiprocket/webhook ─────────────────────────────
router.post('/webhook', async (req, res) => {
  const configuredToken = process.env.SHIPROCKET_WEBHOOK_TOKEN;
  if (!configuredToken) {
    return res.status(503).json({ success: false, message: 'Shiprocket webhook token not configured' });
  }
  const incomingToken = req.headers['x-api-key'];
  if (!safeEqual(incomingToken, configuredToken)) {
    return res.status(401).json({ success: false, message: 'Invalid webhook token' });
  }

  try {
    const payload = req.body || {};
    const orderId = payload.order_id;
    const srOrderId = payload.sr_order_id ? String(payload.sr_order_id) : null;
    const query = orderId ? { orderId } : srOrderId ? { shiprocketOrderId: srOrderId } : null;
    if (!query) return res.status(400).json({ success: false, message: 'Missing order_id' });
    const mongoose = require('mongoose');
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, message: 'Database service temporarily unavailable' });
    }

    const order = await Order.findOne(query);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const oldStatus = order.status;
    if (payload.awb) order.awbCode = String(payload.awb);
    if (payload.courier_name) order.courierName = String(payload.courier_name);
    if (payload.current_status) {
      order.shiprocketStatus = String(payload.current_status);
      const mapped = mapShiprocketStatusToOrderStatus(payload.current_status);
      if (mapped) order.status = mapped;
    }
    order.shiprocketLastSyncAt = new Date();
    await order.save();
    if (order.status !== oldStatus) {
      sendOrderStatusPush(order).catch(() => {});
      dispatchOrderEmailAsync(order);
      sendAdminAlert({
        type: 'shiprocketUpdate',
        title: `Shiprocket Update #${order.orderId}`,
        body: `Shipment status updated to ${order.shiprocketStatus || order.status}.`,
        url: '/admin/#orders',
        tag: `admin-sr-${order.orderId}-${order.status}`,
      }).catch(() => {});
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Shiprocket webhook error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
