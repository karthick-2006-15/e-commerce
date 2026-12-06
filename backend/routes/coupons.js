const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Coupon = require('../models/Coupon');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { COUPON_MIN_ORDER } = require('../utils/pricing');

router.get('/', requireDb, async (req, res) => {
  try {
    const coupons = await Coupon.find({});
    res.json({ coupons });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/validate', async (req, res) => {
  try {
    const code = String(req.body.code || '').trim().toUpperCase();
    const subtotal = Number(req.body.subtotal ?? 0);
    if (!code) return res.status(400).json({ success: false, message: 'Promo code is required' });
    if (!Number.isFinite(subtotal) || subtotal < 0) {
      return res.status(400).json({ success: false, message: 'Valid order subtotal is required' });
    }

    const coupon = await Coupon.findOne({ code, active: true });
    if (!coupon) return res.status(404).json({ success: false, message: 'Invalid or expired promo code' });
    if (coupon.expiresAt && new Date(coupon.expiresAt).getTime() < Date.now()) {
      return res.status(400).json({ success: false, message: 'Promo code has expired' });
    }
    if (coupon.uses >= coupon.maxUses) {
      return res.status(400).json({ success: false, message: 'Promo code usage limit reached' });
    }
    const minOrder = typeof coupon.min === 'number' ? coupon.min : COUPON_MIN_ORDER;
    if (minOrder > 0 && subtotal < minOrder) {
      return res.status(400).json({ success: false, message: `Minimum order ₹${minOrder} required for ${code}` });
    }

    const discount = coupon.type === 'percent'
      ? Math.round((subtotal * coupon.discount) / 100)
      : Math.min(coupon.discount, subtotal);

    res.json({
      success: true,
      code: coupon.code,
      discount,
      value: coupon.discount,
      type: coupon.type,
      min: minOrder,
      expiresAt: coupon.expiresAt || null,
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/', auth, isAdmin, async (req, res) => {
  try {
    if (!req.body.code || req.body.discount === undefined) {
      return res.status(400).json({ error: 'Code and discount are required' });
    }
    const hasExplicitMin = req.body.min !== undefined && req.body.min !== '' && req.body.min !== null;
    const parsedMin = hasExplicitMin ? Number(req.body.min) : COUPON_MIN_ORDER;
    const coupon = await Coupon.create({
      code: String(req.body.code).trim().toUpperCase(),
      discount: Number(req.body.discount),
      type: req.body.type === 'flat' ? 'flat' : 'percent',
      min: Number.isFinite(parsedMin) && parsedMin >= 0 ? parsedMin : COUPON_MIN_ORDER,
      maxUses: Number(req.body.maxUses) || 100,
      ...(req.body.expiresAt ? { expiresAt: new Date(req.body.expiresAt) } : {}),
      active: req.body.active !== false,
    });
    res.status(201).json({ coupon });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.put('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'Coupon not found' });
    }
    const updates = {};
    if (req.body.active !== undefined) updates.active = Boolean(req.body.active);
    if (req.body.discount !== undefined) updates.discount = Number(req.body.discount);
    if (req.body.min !== undefined) updates.min = Number(req.body.min);
    if (req.body.maxUses !== undefined) updates.maxUses = Number(req.body.maxUses);
    if (req.body.expiresAt !== undefined) updates.expiresAt = req.body.expiresAt ? new Date(req.body.expiresAt) : null;
    const coupon = await Coupon.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true });
    if (!coupon) return res.status(404).json({ error: 'Coupon not found' });
    res.json({ coupon });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.delete('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'Coupon not found' });
    }
    const deleted = await Coupon.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Coupon not found' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
