// routes/products.js — MongoDB version
const express = require('express');
const router  = express.Router();
const mongoose = require('mongoose');
const Product = require('../models/Product');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');

function isSafeImage(val) {
  if (!val) return true;
  const s = String(val).trim();
  return /^https?:\/\//i.test(s) || /^assets\//i.test(s) || /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(s);
}

// ── GET ALL PRODUCTS ─────────────────────────────────────────
router.get('/', requireDb, async (req, res) => {
  try {
    const { category, minPrice, maxPrice, sortBy } = req.query;
    const filter = {};
    if (category) {
      const escaped = category.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      filter.category = { $regex: new RegExp(escaped, 'i') };
    }
    if (minPrice || maxPrice) {
      filter.price = {};
      if (minPrice) filter.price.$gte = parseInt(minPrice);
      if (maxPrice) filter.price.$lte = parseInt(maxPrice);
    }
    let sort = {};
    if (sortBy === 'price_asc')  sort = { price:  1 };
    if (sortBy === 'price_desc') sort = { price: -1 };
    if (sortBy === 'rating')     sort = { rating: -1 };

    const products = await Product.find(filter).sort(sort);
    res.json({ success: true, count: products.length, products });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── GET SINGLE PRODUCT ───────────────────────────────────────
router.get('/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── ADD PRODUCT ──────────────────────────────────────────────
router.post('/', auth, isAdmin, async (req, res) => {
  try {
    const { name, category, price, pricePerKg, oldPrice, weight, badge, rating, emoji, image, desc, description, ingredients, tags, stock } = req.body;
    const parsedPrice = parseFloat(pricePerKg ?? price);
    if (!name || !String(name).trim() || Number.isNaN(parsedPrice) || parsedPrice <= 0) {
      return res.status(400).json({ success: false, message: 'Valid name and positive price are required' });
    }
    const parsedStock = stock !== undefined ? parseInt(stock, 10) : 100;
    if (Number.isNaN(parsedStock) || parsedStock < 0) {
      return res.status(400).json({ success: false, message: 'Stock must be a non-negative integer' });
    }
    if (!isSafeImage(image)) {
      return res.status(400).json({ success: false, message: 'Invalid image URL or data format' });
    }

    const product = await Product.create({
      name:        String(name).trim(),
      category:    category    || 'General',
      price:       parsedPrice,
      pricePerKg:  parsedPrice,
      oldPrice:    parseFloat(oldPrice) || 0,
      weight:      weight      || '',
      badge:       badge       || '',
      rating:      parseFloat(rating)   || 4.5,
      emoji:       emoji       || '🍰',
      image:       image       || '',
      description: desc || description || '',
      ingredients: ingredients || '',
      tags:        tags        || [],
      stock:       parsedStock,
      reviews:     0,
    });
    res.status(201).json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── UPDATE PRODUCT ───────────────────────────────────────────
router.put('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const { name, category, price, pricePerKg, oldPrice, weight, badge, rating, emoji, image, desc, description, ingredients, tags, stock } = req.body;
    const parsedPrice = (pricePerKg ?? price) !== undefined ? parseFloat(pricePerKg ?? price) : undefined;
    if (parsedPrice !== undefined && (Number.isNaN(parsedPrice) || parsedPrice <= 0)) {
      return res.status(400).json({ success: false, message: 'Price must be a positive number' });
    }
    const parsedStock = stock !== undefined ? parseInt(stock, 10) : undefined;
    if (parsedStock !== undefined && (Number.isNaN(parsedStock) || parsedStock < 0)) {
      return res.status(400).json({ success: false, message: 'Stock must be a non-negative integer' });
    }
    if (image !== undefined && !isSafeImage(image)) {
      return res.status(400).json({ success: false, message: 'Invalid image URL or data format' });
    }

    const updated = await Product.findByIdAndUpdate(
      req.params.id,
      {
        ...(name        && { name: String(name).trim() }),
        ...(category    && { category }),
        ...(parsedPrice !== undefined && { price: parsedPrice, pricePerKg: parsedPrice }),
        ...(oldPrice !== undefined && { oldPrice: parseFloat(oldPrice) || 0 }),
        ...(weight      !== undefined && { weight }),
        ...(badge       !== undefined && { badge }),
        ...(rating      && { rating: parseFloat(rating) }),
        ...(emoji       !== undefined && { emoji }),
        ...(image       !== undefined && { image }),
        ...((desc !== undefined || description !== undefined) && { description: desc ?? description }),
        ...(ingredients !== undefined && { ingredients }),
        ...(tags        && { tags }),
        ...(parsedStock !== undefined && { stock: parsedStock }),
      },
      { new: true, runValidators: true }
    );
    if (!updated) return res.status(404).json({ success: false, message: 'Product not found' });
    res.json({ success: true, product: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── DELETE PRODUCT ───────────────────────────────────────────
router.delete('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const deleted = await Product.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ success: false, message: 'Product not found' });
    res.json({ success: true, message: `Product "${deleted.name}" deleted successfully` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;