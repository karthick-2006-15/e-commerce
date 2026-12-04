const express = require('express');
const router = express.Router();
const PushSubscription = require('../models/PushSubscription');
const { auth, optionalAuth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { sendPromoCampaignPush } = require('../services/push');

// ── GET /api/push/vapid-public-key ────────────────────────────
router.get('/vapid-public-key', (req, res) => {
  const publicKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
  if (!publicKey) {
    return res.status(503).json({ success: false, message: 'Web Push is not configured' });
  }
  res.json({ success: true, publicKey });
});

// ── POST /api/push/subscribe ──────────────────────────────────
router.post('/subscribe', optionalAuth, requireDb, async (req, res) => {
  try {
    const { subscription, promoOptIn, orderOptIn, orderId } = req.body || {};
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ success: false, message: 'Valid PushSubscription object is required' });
    }

    const update = {
      keys: {
        p256dh: String(subscription.keys.p256dh),
        auth:   String(subscription.keys.auth),
      },
      orderOptIn: orderOptIn !== false,
      promoOptIn: Boolean(promoOptIn),
      userAgent:  String(req.headers['user-agent'] || '').slice(0, 300),
    };
    if (req.user?.id) update.userId = req.user.id;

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
    const title = String(req.body?.title || '').trim();
    const body  = String(req.body?.body || '').trim();
    const url   = String(req.body?.url || '/#shop').trim();

    if (!title || !body) {
      return res.status(400).json({ success: false, message: 'Campaign title and message body are required' });
    }

    const result = await sendPromoCampaignPush({ title, body, url });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
