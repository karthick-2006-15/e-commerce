const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Category = require('../models/Category');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');

router.get('/', requireDb, async (req, res) => {
  try {
    const categories = await Category.find({});
    res.json({ categories });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', auth, isAdmin, async (req, res) => {
  try {
    if (!req.body.name || !String(req.body.name).trim()) {
      return res.status(400).json({ error: 'Category name is required' });
    }
    if (req.body.image && !/^(https?:\/\/|assets\/|data:image\/(png|jpe?g|webp|gif);base64,)/i.test(String(req.body.image).trim())) {
      return res.status(400).json({ error: 'Invalid category image URL or data format' });
    }
    const category = await Category.create({
      name: String(req.body.name).trim(),
      emoji: req.body.emoji || '📦',
      image: req.body.image || '',
    });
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
    if (req.body.image !== undefined) updates.image = req.body.image;
    const category = await Category.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true });
    if (!category) return res.status(404).json({ error: 'Category not found' });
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
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
