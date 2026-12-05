const express = require('express');
const router = express.Router();
const PushSubscription = require('../models/PushSubscription');
const User = require('../models/User');
const { auth, optionalAuth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const {
  DEFAULT_PREFERENCES,
  normalizeNotificationPrefs,
  sendPromoCampaignPush,
} = require('../services/push');

// ── GET /api/push/vapid-public-key ────────────────────────────
router.get('/vapid-public-key', (req, res) => {
  let publicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  if ((publicKey.startsWith('"') && publicKey.endsWith('"')) || (publicKey.startsWith("'") && publicKey.endsWith("'"))) {
    publicKey = publicKey.slice(1, -1).trim();
  }
  if (!publicKey) {
    return res.status(503).json({ success: false, message: 'Web Push is not configured' });
  }
  res.json({ success: true, publicKey });
});

// ── GET /api/push/preferences ─────────────────────────────────
router.get('/preferences', optionalAuth, requireDb, async (req, res) => {
  try {
    if (req.user?.id) {
      const user = await User.findById(req.user.id, 'notificationPreferences').lean();
      const norm = normalizeNotificationPrefs(user?.notificationPreferences || DEFAULT_PREFERENCES);
      return res.json({ success: true, ...norm });
    }
    const endpoint = String(req.query.endpoint || '').trim();
    if (endpoint) {
      const sub = await PushSubscription.findOne({ endpoint }, 'preferences orderOptIn promoOptIn').lean();
      if (sub) {
        const norm = normalizeNotificationPrefs(sub.preferences || DEFAULT_PREFERENCES);
        return res.json({ success: true, ...norm, subscribed: true });
      }
    }
    res.json({ success: true, ...normalizeNotificationPrefs(DEFAULT_PREFERENCES), subscribed: false });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── PUT /api/push/preferences ─────────────────────────────────
router.put('/preferences', optionalAuth, requireDb, async (req, res) => {
  try {
    const { preferences, endpoint } = req.body || {};
    if (!preferences || typeof preferences !== 'object') {
      return res.status(400).json({ success: false, message: 'Valid preferences object is required' });
    }
    const norm = normalizeNotificationPrefs(preferences);

    if (req.user?.id) {
      await User.findByIdAndUpdate(req.user.id, { $set: { notificationPreferences: norm.preferences } });
      await PushSubscription.updateMany(
        { userId: req.user.id },
        { $set: { preferences: norm.preferences, orderOptIn: norm.orderOptIn, promoOptIn: norm.promoOptIn } }
      );
    }

    if (endpoint) {
      await PushSubscription.findOneAndUpdate(
        { endpoint: String(endpoint) },
        { $set: { preferences: norm.preferences, orderOptIn: norm.orderOptIn, promoOptIn: norm.promoOptIn } }
      );
    }

    res.json({ success: true, ...norm });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── POST /api/push/subscribe ──────────────────────────────────
router.post('/subscribe', optionalAuth, requireDb, async (req, res) => {
  try {
    const { subscription, promoOptIn, orderOptIn, orderId, preferences } = req.body || {};
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ success: false, message: 'Valid PushSubscription object is required' });
    }

    const basePrefs = preferences
      ? normalizeNotificationPrefs(preferences)
      : normalizeNotificationPrefs({
          transactional: {
            orderConfirmed: orderOptIn !== false,
            orderShipped:   orderOptIn !== false,
            outForDelivery: orderOptIn !== false,
            orderDelivered: orderOptIn !== false,
          },
          promotional: {
            newOffers:         Boolean(promoOptIn),
            festivalDiscounts: Boolean(promoOptIn),
            newProducts:       Boolean(promoOptIn),
            specialCoupons:    Boolean(promoOptIn),
          },
        });

    const update = {
      keys: {
        p256dh: String(subscription.keys.p256dh),
        auth:   String(subscription.keys.auth),
      },
      orderOptIn:  basePrefs.orderOptIn,
      promoOptIn:  basePrefs.promoOptIn,
      preferences: basePrefs.preferences,
      userAgent:   String(req.headers['user-agent'] || '').slice(0, 300),
    };
    if (req.user?.id) {
      update.userId = req.user.id;
      await User.findByIdAndUpdate(req.user.id, { $set: { notificationPreferences: basePrefs.preferences } });
    }

    const ops = { $set: update };
    if (orderId) {
      ops.$addToSet = { orderIds: String(orderId) };
    }

    const saved = await PushSubscription.findOneAndUpdate(
      { endpoint: String(subscription.endpoint) },
      ops,
      { upsert: true, returnDocument: 'after' }
    );

    res.status(201).json({
      success: true,
      subscription: {
        id: saved._id,
        orderOptIn: saved.orderOptIn,
        promoOptIn: saved.promoOptIn,
        preferences: saved.preferences,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── POST /api/push/unsubscribe ────────────────────────────────
router.post('/unsubscribe', requireDb, async (req, res) => {
  try {
    const endpoint = req.body?.endpoint;
    if (!endpoint) return res.status(400).json({ success: false, message: 'Endpoint is required' });
    await PushSubscription.deleteOne({ endpoint: String(endpoint) });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── GET /api/push/stats (Admin) ───────────────────────────────
router.get('/stats', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const [total, promoOptIn, orderOptIn] = await Promise.all([
      PushSubscription.countDocuments({}),
      PushSubscription.countDocuments({ promoOptIn: true }),
      PushSubscription.countDocuments({ orderOptIn: true }),
    ]);
    res.json({ success: true, total, promoOptIn, orderOptIn });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── POST /api/push/campaign (Admin) ───────────────────────────
router.post('/campaign', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const title    = String(req.body?.title || '').trim();
    const body     = String(req.body?.body || '').trim();
    const url      = String(req.body?.url || '/#shop').trim();
    const category = String(req.body?.category || 'newOffers').trim();

    if (!title || !body) {
      return res.status(400).json({ success: false, message: 'Campaign title and message body are required' });
    }

    const result = await sendPromoCampaignPush({ title, body, url, category });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
