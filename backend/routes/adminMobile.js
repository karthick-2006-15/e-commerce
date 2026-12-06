const express = require('express');
const router = express.Router();
const Order = require('../models/Order');
const Product = require('../models/Product');
const User = require('../models/User');
const PaymentSession = require('../models/PaymentSession');
const AdminPushSubscription = require('../models/AdminPushSubscription');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const {
  DEFAULT_ADMIN_PREFS,
  normalizeAdminPushPrefs,
  sendAdminAlert,
} = require('../services/adminPush');
const { getVapidConfigStatus } = require('../services/push');
const { cleanEnvValue } = require('../services/razorpay');
const { getCloudinaryHealth } = require('../utils/imageStorage');
const { getPublicSmtpSummary, runSmtpDiagnostics } = require('../services/emailService');
const mongoose = require('mongoose');

const LOW_STOCK_THRESHOLD = 5;

// SECURITY: Never allow browser/proxy/SW caching of authenticated admin responses
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  next();
});

// ── GET /api/admin/session (Lightweight JWT session validation for Admin Panel) ─
router.get('/session', auth, isAdmin, (req, res) => {
  res.json({
    success: true,
    user: {
      id: req.user.id,
      email: req.user.email || '',
      role: req.user.role,
    },
    expiresAt: req.user.exp ? req.user.exp * 1000 : null,
  });
});

// ── GET /api/admin/dashboard-stats (100% Live MongoDB Data) ───
router.get('/dashboard-stats', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfWeek = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const startOfMonth = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const [
      confirmedOrders,
      pendingOrdersCount,
      unreconciledCount,
      lowStockProducts,
      totalProducts,
      totalCustomers,
    ] = await Promise.all([
      Order.find({ status: { $ne: 'pending' } }).sort({ createdAt: -1 }).limit(500).lean(),
      PaymentSession.countDocuments({ orderId: null, status: { $in: ['created', 'processing'] } }),
      PaymentSession.countDocuments({
        $or: [
          { reconciliationStatus: 'manual_investigation' },
          { reconciliationStatus: 'required' },
          { razorpayStatus: 'captured', orderId: null },
        ],
      }),
      Product.find({ stock: { $lte: LOW_STOCK_THRESHOLD }, active: { $ne: false } })
        .select('name category stock price pricePerKg image')
        .sort({ stock: 1 })
        .limit(20)
        .lean(),
      Product.countDocuments({ active: { $ne: false } }),
      User.countDocuments({ role: { $ne: 'admin' } }),
    ]);

    let todayRevenue = 0;
    let todayPaidOrders = 0;
    let totalRevenue = 0;
    let weeklyRevenue = 0;
    let weeklyOrders = 0;
    let monthlyRevenue = 0;
    let monthlyOrders = 0;

    const statusCounts = {
      pending: pendingOrdersCount,
      processing: 0,
      shipped: 0,
      delivered: 0,
      cancelled: 0,
      confirmed: 0,
    };

    const dailyMap = new Map();
    for (let i = 6; i >= 0; i--) {
      const d = new Date(startOfToday.getTime() - i * 86400000);
      const key = d.toISOString().slice(0, 10);
      dailyMap.set(key, { date: key, label: d.toLocaleDateString('en-IN', { weekday: 'short' }), revenue: 0, orders: 0 });
    }

    for (const o of confirmedOrders) {
      const amt = Number(o.total || 0);
      const st = String(o.status || 'confirmed').toLowerCase();
      const created = new Date(o.createdAt);

      if (st === 'cancelled') {
        statusCounts.cancelled++;
      } else {
        totalRevenue += amt;
        if (st === 'confirmed') statusCounts.confirmed++;
        if (['confirmed', 'preparing', 'packed'].includes(st)) statusCounts.processing++;
        if (['shipped', 'out_for_delivery'].includes(st)) statusCounts.shipped++;
        if (st === 'delivered') statusCounts.delivered++;

        if (created >= startOfToday) {
          todayRevenue += amt;
          todayPaidOrders++;
        }
        if (created >= startOfWeek) {
          weeklyRevenue += amt;
          weeklyOrders++;
          const key = created.toISOString().slice(0, 10);
          if (dailyMap.has(key)) {
            const entry = dailyMap.get(key);
            entry.revenue += amt;
            entry.orders += 1;
          }
        }
        if (created >= startOfMonth) {
          monthlyRevenue += amt;
          monthlyOrders++;
        }
      }
    }

    const recentOrders = confirmedOrders.slice(0, 10).map(o => ({
      orderId: o.orderId,
      status: o.status,
      total: o.total,
      payment: o.payment,
      recoveredPayment: Boolean(o.recoveredPayment),
      shiprocketSyncStatus: o.shiprocketSyncStatus,
      address: o.address,
      items: (o.items || []).map(i => ({
        name: i.name,
        qty: i.qty,
        weight: i.weight,
        price: i.price,
      })),
      createdAt: o.createdAt,
    }));

    res.json({
      success: true,
      stats: {
        todayRevenue,
        todayPaidOrders,
        totalRevenue,
        totalPaidOrders: confirmedOrders.filter(o => o.status !== 'cancelled').length,
        totalProducts,
        totalCustomers,
        unreconciledCount,
        statusCounts,
        weeklySales: {
          revenue: weeklyRevenue,
          orders: weeklyOrders,
          days: Array.from(dailyMap.values()),
        },
        monthlySales: {
          revenue: monthlyRevenue,
          orders: monthlyOrders,
        },
        lowStockProducts,
        recentOrders,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── ADMIN PUSH SUBSCRIPTION MANAGEMENT ────────────────────────
router.get('/push/preferences', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const endpoint = String(req.query.endpoint || '').trim();
    const subs = await AdminPushSubscription.find({ adminId: req.user.id }).lean();
    const current = endpoint ? subs.find(s => s.endpoint === endpoint) : subs[0];
    res.json({
      success: true,
      subscribed: Boolean(current),
      deviceCount: subs.length,
      preferences: normalizeAdminPushPrefs(current?.preferences || DEFAULT_ADMIN_PREFS),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/push/subscribe', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const { subscription, preferences, deviceLabel } = req.body || {};
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ success: false, message: 'Valid PushSubscription object is required' });
    }
    const normPrefs = normalizeAdminPushPrefs(preferences || DEFAULT_ADMIN_PREFS);
    const saved = await AdminPushSubscription.findOneAndUpdate(
      { endpoint: String(subscription.endpoint) },
      {
        $set: {
          adminId: req.user.id,
          keys: {
            p256dh: String(subscription.keys.p256dh),
            auth: String(subscription.keys.auth),
          },
          preferences: normPrefs,
          deviceLabel: String(deviceLabel || 'Admin Mobile').slice(0, 80),
          userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
        },
      },
      { upsert: true, returnDocument: 'after' }
    ).lean();

    res.status(201).json({
      success: true,
      subscription: { id: saved._id, preferences: saved.preferences },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.put('/push/preferences', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const { preferences } = req.body || {};
    if (!preferences || typeof preferences !== 'object') {
      return res.status(400).json({ success: false, message: 'Valid preferences object is required' });
    }
    const normPrefs = normalizeAdminPushPrefs(preferences);
    await AdminPushSubscription.updateMany(
      { adminId: req.user.id },
      { $set: { preferences: normPrefs } }
    );
    res.json({ success: true, preferences: normPrefs });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/push/unsubscribe', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const endpoint = String(req.body?.endpoint || '').trim();
    if (!endpoint) return res.status(400).json({ success: false, message: 'Endpoint is required' });
    await AdminPushSubscription.deleteOne({ endpoint, adminId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/push/test', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const result = await sendAdminAlert({
      type: 'test',
      title: 'Swamy Bakery Admin Test Alert',
      body: 'Push notifications are active on this administrator device.',
      url: '/admin/#dashboard',
      tag: `admin-test-${Date.now()}`,
      targetAdminId: req.user.id,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── GET /api/admin/config-health (Safe boolean readiness — NEVER exposes secrets) ──
router.get('/config-health', auth, isAdmin, (req, res) => {
  const mode = cleanEnvValue(process.env.RAZORPAY_MODE || 'test').toLowerCase() === 'live' ? 'live' : 'test';
  const rzpKeyId = cleanEnvValue(
    mode === 'live'
      ? (process.env.RAZORPAY_LIVE_KEY_ID || process.env.RAZORPAY_KEY_ID)
      : (process.env.RAZORPAY_TEST_KEY_ID || process.env.RAZORPAY_KEY_ID)
  );
  const rzpKeySecret = cleanEnvValue(
    mode === 'live'
      ? (process.env.RAZORPAY_LIVE_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET)
      : (process.env.RAZORPAY_TEST_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET)
  );
  const rzpWebhookSecret = cleanEnvValue(
    mode === 'live'
      ? (process.env.RAZORPAY_LIVE_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET)
      : (process.env.RAZORPAY_TEST_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET)
  );
  const keyPrefix = rzpKeyId.startsWith('rzp_live_') ? 'rzp_live_' : (rzpKeyId.startsWith('rzp_test_') ? 'rzp_test_' : (rzpKeyId ? 'unknown' : 'missing'));
  const modeKeyAligned = (mode === 'live' && keyPrefix === 'rzp_live_') || (mode === 'test' && keyPrefix === 'rzp_test_');

  res.json({
    success: true,
    nodeEnv: process.env.NODE_ENV || 'development',
    mongo: {
      connected: mongoose.connection.readyState === 1,
      envVarUsed: process.env.MONGO_URI ? 'MONGO_URI' : (process.env.MONGODB_URI ? 'MONGODB_URI' : 'MISSING'),
    },
    razorpay: {
      mode,
      keyPrefix,
      hasKeyId: Boolean(rzpKeyId),
      hasKeySecret: Boolean(rzpKeySecret),
      hasWebhookSecret: Boolean(rzpWebhookSecret),
      modeKeyAligned,
    },
    vapid: getVapidConfigStatus(),
    shiprocket: {
      configured: Boolean(process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD),
      hasWebhookToken: Boolean(process.env.SHIPROCKET_WEBHOOK_TOKEN),
    },
    smtp: getPublicSmtpSummary(),
    cloudinary: getCloudinaryHealth(),
  });
});

// ── GET /api/admin/smtp-diagnostics (Admin-only zero-email SMTP & port 465/587 probe) ──
// Strictly authenticated admin-only diagnostic. NEVER sends an email and NEVER exposes credentials.
router.get('/smtp-diagnostics', auth, isAdmin, async (req, res) => {
  try {
    const report = await runSmtpDiagnostics({ timeoutMs: 5000 });
    res.json({ success: true, ...report });
  } catch (err) {
    res.status(500).json({ success: false, message: 'SMTP diagnostic failed unexpectedly' });
  }
});

module.exports = router;
