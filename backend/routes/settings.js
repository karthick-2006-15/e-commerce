const express = require('express');
const router = express.Router();
const StoreSettings = require('../models/StoreSettings');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { getCache, setCache, invalidateCache } = require('../utils/cache');

const DEFAULTS = {
  storeName: 'Swamy Bakery',
  tagline: 'Freshly Baked Happiness Delivered',
  phone: '+91 9080729355',
  email: 'swamybakery3@gmail.com',
  address: 'Kanyakumari, Tamil Nadu – 629802',
  freeDeliveryAbove: 999,
  deliveryCharge: 79,
};

router.get('/', requireDb, async (req, res) => {
  try {
    const cached = getCache('settings');
    if (cached) return res.json({ success: true, settings: cached });

    let doc = await StoreSettings.findOne({ key: 'default' }).lean();
    if (!doc) {
      doc = { key: 'default', ...DEFAULTS };
    }
    setCache('settings', doc, 60000);
    res.json({ success: true, settings: doc });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.put('/', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const { storeName, tagline, phone, email, address, freeDeliveryAbove, deliveryCharge } = req.body || {};
    const update = {
      ...(storeName !== undefined ? { storeName: String(storeName).trim().slice(0, 120) } : {}),
      ...(tagline !== undefined ? { tagline: String(tagline).trim().slice(0, 200) } : {}),
      ...(phone !== undefined ? { phone: String(phone).trim().slice(0, 30) } : {}),
      ...(email !== undefined ? { email: String(email).trim().slice(0, 120) } : {}),
      ...(address !== undefined ? { address: String(address).trim().slice(0, 300) } : {}),
      ...(freeDeliveryAbove !== undefined ? { freeDeliveryAbove: Math.max(0, Number(freeDeliveryAbove) || 0) } : {}),
      ...(deliveryCharge !== undefined ? { deliveryCharge: Math.max(0, Number(deliveryCharge) || 0) } : {}),
      updatedBy: req.user?.id || null,
    };

    const settings = await StoreSettings.findOneAndUpdate(
      { key: 'default' },
      { $set: update, $setOnInsert: { key: 'default' } },
      { returnDocument: 'after', upsert: true, runValidators: true }
    ).lean();

    invalidateCache('settings');
    res.json({ success: true, settings });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

module.exports = router;
