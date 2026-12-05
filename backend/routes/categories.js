const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Category = require('../models/Category');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { isSafeImage, persistImageIfBase64 } = require('../utils/imageStorage');
const { getCache, setCache, invalidateCache } = require('../utils/cache');

router.get('/', requireDb, async (req, res) => {
  try {
    const cached = getCache('categories:all');
    if (cached) {
      res.set('Cache-Control', 'public, max-age=60');
      res.set('X-Cache', 'HIT');
      return res.json(cached);
    }
    const categories = await Category.find({}).lean();
    const payload = { categories };
    setCache('categories:all', payload, 60000);
    res.set('Cache-Control', 'public, max-age=60');
    res.set('X-Cache', 'MISS');
    res.json(payload);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', auth, isAdmin, async (req, res) => {
  try {
    if (!req.body.name || !String(req.body.name).trim()) {
      return res.status(400).json({ error: 'Category name is required' });
    }
    if (req.body.image && !isSafeImage(req.body.image)) {
      return res.status(400).json({ error: 'Invalid category image URL or data format' });
    }
    const storedImage = req.body.image ? persistImageIfBase64(req.body.image, req.body.name) : '';
    const category = await Category.create({
      name: String(req.body.name).trim(),
      emoji: req.body.emoji || '📦',
      image: storedImage,
    });
    invalidateCache('categories');
    res.status(201).json({ category });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.put('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'Category not found' });
    }
    const updates = {};
    if (req.body.name !== undefined) updates.name = String(req.body.name).trim();
    if (req.body.emoji !== undefined) updates.emoji = req.body.emoji;
    if (req.body.image !== undefined) {
      if (req.body.image && !isSafeImage(req.body.image)) {
        return res.status(400).json({ error: 'Invalid category image URL or data format' });
      }
      updates.image = req.body.image ? persistImageIfBase64(req.body.image, req.body.name || req.params.id) : '';
    }
    const category = await Category.findByIdAndUpdate(req.params.id, updates, { returnDocument: 'after', runValidators: true });
    if (!category) return res.status(404).json({ error: 'Category not found' });
    invalidateCache('categories');
    res.json({ category });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.delete('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'Category not found' });
    }
    const deleted = await Category.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Category not found' });
    invalidateCache('categories');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
